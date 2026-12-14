import { describe, expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** Employee Integration Phase 5: the scenario submission logic, the confirmation (D7), the form and the feedback. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }) }));

import {
  SCENARIO_MESSAGES,
  buildScenarioResponses,
  cancelConfirmation,
  confirmScenarioSubmission,
  interpretScenarioResponse,
  openConfirmation,
  retryScenarioSubmission,
  runScenarioSubmission,
  scenarioLoginLocation,
  scenarioSubmissionUrl,
  type ScenarioAttempt,
  type ScenarioViewState,
} from "./scenario-submission";
import { ScenarioFeedbackList, ScenarioForm } from "./scenario-form";
import type { ScenarioItemView } from "@/types/employee-training";

const MISSION = "a0000000-0000-4000-8000-000000000003";
const S1 = "5c000000-0000-4000-8000-000000000001";
const S2 = "5c000000-0000-4000-8000-000000000002";
const SCENARIOS: ScenarioItemView[] = [
  { id: S1, title: "A spill", situation: "Oil on the walkway.", options: ["Report it", "Walk around it"] },
  { id: S2, title: "A guard is missing", situation: "The guard is off.", options: ["Run the machine", "Stop and report", "Ask a colleague"] },
];
const SELECTIONS = { [S2]: 2, [S1]: 0 };
const SENT = [{ scenarioId: S1, selectedOptionIndex: 0 }, { scenarioId: S2, selectedOptionIndex: 2 }];
const FEEDBACK = [
  { scenarioId: S1, selectedOptionIndex: 0, isCorrect: true, correctResponse: "Report it", correctOptionIndex: 0, explanation: "Reporting protects others." },
  { scenarioId: S2, selectedOptionIndex: 2, isCorrect: false, correctResponse: "Stop and report", correctOptionIndex: 1, explanation: null },
];
const OK_BODY = { success: true, result: { missionId: MISSION, attempt: 1, replayed: false, completionPercentage: 100, feedback: FEEDBACK } };

const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function harness(answers: (() => Promise<Response>)[], selections: Record<string, number> = SELECTIONS) {
  const ids = ["id-1", "id-2", "id-3"];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = answers.shift();
    if (!next) throw new Error("no answer");
    return next();
  }) as unknown as typeof fetch;
  const states: ScenarioViewState[] = [];
  const h = {
    calls,
    states,
    selections: { ...selections },
    refresh: jest.fn(),
    navigate: jest.fn(),
    attemptRef: { current: null as ScenarioAttempt | null },
    pendingRef: { current: false },
    createRequestId: jest.fn(() => ids.shift() as string),
    args: () => ({
      missionId: MISSION, scenarios: SCENARIOS, selections: h.selections, fetcher, createRequestId: h.createRequestId,
      attemptRef: h.attemptRef, pendingRef: h.pendingRef, setState: (state: ScenarioViewState) => states.push(state),
      refresh: h.refresh, navigate: h.navigate,
    }),
    run: () => runScenarioSubmission(h.args()),
    bodies: () => calls.map((c) => String(c.init.body)),
  };
  return h;
}

describe("building the responses", () => {
  it("builds the responses in displayed scenario order, whatever order they were chosen in", () => {
    expect(buildScenarioResponses(SCENARIOS, SELECTIONS)).toEqual(SENT);
  });

  it("returns null while any scenario is unanswered or a selection is out of range", () => {
    expect(buildScenarioResponses(SCENARIOS, { [S1]: 0 })).toBeNull();
    expect(buildScenarioResponses(SCENARIOS, { [S1]: 0, [S2]: 3 })).toBeNull();
    expect(buildScenarioResponses([], {})).toBeNull();
  });

  it("builds the route URL and the login return location", () => {
    expect(scenarioSubmissionUrl(MISSION)).toBe(`/api/training/missions/${MISSION}/scenario`);
    expect(scenarioLoginLocation(MISSION)).toBe(`/login?redirect=${encodeURIComponent(`/scenario/${MISSION}`)}`);
  });
});

describe("confirmation (D7)", () => {
  it("opens only when every scenario is answered, and sends nothing", async () => {
    const h = harness([json(200, OK_BODY)]);
    expect(openConfirmation({ status: "idle" }, SCENARIOS, { [S1]: 0 })).toEqual({ status: "idle" });
    const confirming = openConfirmation({ status: "idle" }, SCENARIOS, SELECTIONS);
    expect(confirming).toEqual({ status: "confirming" });
    expect(h.calls).toHaveLength(0);
    expect(h.createRequestId).not.toHaveBeenCalled();
  });

  it("opens again after a definitive error, but not while pending, uncertain, submitted or completed", () => {
    expect(openConfirmation({ status: "error", message: "x" }, SCENARIOS, SELECTIONS)).toEqual({ status: "confirming" });
    for (const state of [
      { status: "pending" }, { status: "uncertain", message: "x" }, { status: "confirming" },
      { status: "submitted", message: "x", feedback: [] }, { status: "completed", message: "x" },
    ] as ScenarioViewState[]) {
      expect(openConfirmation(state, SCENARIOS, SELECTIONS)).toBe(state);
    }
  });

  it("'Go back and review answers' closes the confirmation, keeps the selections and sends nothing", () => {
    const h = harness([json(200, OK_BODY)]);
    const before = { ...h.selections };
    expect(cancelConfirmation({ status: "confirming" })).toEqual({ status: "idle" });
    expect(cancelConfirmation({ status: "pending" })).toEqual({ status: "pending" });
    expect(h.selections).toEqual(before);
    expect(h.calls).toHaveLength(0);
  });

  it("'Confirm submission' sends exactly one request, and only from the confirmation", async () => {
    const h = harness([json(200, OK_BODY), json(200, OK_BODY)]);
    await confirmScenarioSubmission({ status: "idle" }, h.args());
    expect(h.calls).toHaveLength(0);
    await confirmScenarioSubmission({ status: "confirming" }, h.args());
    expect(h.calls).toHaveLength(1);
  });

  it("a double confirmation sends one request", async () => {
    let release: (response: Response) => void = () => undefined;
    const h = harness([() => new Promise<Response>((resolve) => { release = resolve; })]);
    const first = confirmScenarioSubmission({ status: "confirming" }, h.args());
    await confirmScenarioSubmission({ status: "confirming" }, h.args());
    expect(h.calls).toHaveLength(1);
    release(new Response(JSON.stringify(OK_BODY), { status: 200 }));
    await first;
    expect(h.calls).toHaveLength(1);
    expect(h.createRequestId).toHaveBeenCalledTimes(1);
  });
});

describe("interpretScenarioResponse", () => {
  it("a submission shows 'Scenario complete.' with the rebuilt feedback, and refreshes", () => {
    const out = interpretScenarioResponse(MISSION, 200, OK_BODY, SENT);
    expect(out.state).toEqual({ status: "submitted", message: "Scenario complete.", feedback: FEEDBACK });
    expect(out).toMatchObject({ refresh: true, keepAttempt: false });
    expect(JSON.stringify(out)).not.toMatch(/xpAwarded|\bXP\b|correctCount|scenarioCount|score|passed|failed/i);
  });

  it("a replay of the same submission is shown the same way", () => {
    const out = interpretScenarioResponse(MISSION, 200, { success: true, result: { ...OK_BODY.result, replayed: true } }, SENT);
    expect(out.state.status).toBe("submitted");
  });

  it.each([
    ["no success flag", { result: OK_BODY.result }],
    ["another mission", { success: true, result: { ...OK_BODY.result, missionId: "a0000000-0000-4000-8000-0000000000ff" } }],
    ["no replayed flag", { success: true, result: { ...OK_BODY.result, replayed: undefined } }],
    ["no feedback", { success: true, result: { ...OK_BODY.result, feedback: undefined } }],
    ["feedback for fewer scenarios", { success: true, result: { ...OK_BODY.result, feedback: [FEEDBACK[0]] } }],
    ["feedback with an extra key", { success: true, result: { ...OK_BODY.result, feedback: [{ ...FEEDBACK[0], score: 100 }, FEEDBACK[1]] } }],
    ["feedback for another scenario", { success: true, result: { ...OK_BODY.result, feedback: [{ ...FEEDBACK[0], scenarioId: "5c000000-0000-4000-8000-0000000000ff" }, FEEDBACK[1]] } }],
    ["a duplicated scenario", { success: true, result: { ...OK_BODY.result, feedback: [FEEDBACK[0], FEEDBACK[0]] } }],
    ["feedback with another selected option", { success: true, result: { ...OK_BODY.result, feedback: [{ ...FEEDBACK[0], selectedOptionIndex: 1 }, FEEDBACK[1]] } }],
    ["no body", null],
  ])("an unexpected 200 (%s) is uncertain and keeps the attempt", (_label, body) => {
    const out = interpretScenarioResponse(MISSION, 200, body, SENT);
    expect(out.state.status).toBe("uncertain");
    expect(out.keepAttempt).toBe(true);
    expect(JSON.stringify(out)).not.toContain("Reporting protects others.");
  });

  it("already completed shows the completed state and refreshes", () => {
    const out = interpretScenarioResponse(MISSION, 409, { success: false, outcome: "already_completed", error: "You've already completed this scenario." }, SENT);
    expect(out.state).toEqual({ status: "completed", message: SCENARIO_MESSAGES.completed });
    expect(out).toMatchObject({ refresh: true, keepAttempt: false });
  });

  it.each([
    [400, "error", false, true, false],
    [401, "error", false, false, true],
    [403, "error", false, false, false],
    [404, "error", false, true, false],
    [409, "error", false, true, false],
    [429, "uncertain", true, false, false],
    [500, "uncertain", true, false, false],
    [503, "uncertain", true, false, false],
  ])("status %i -> %s keepAttempt=%p refresh=%p login=%p", (status, kind, keep, refresh, login) => {
    const out = interpretScenarioResponse(MISSION, status, { success: false, outcome: "x", error: "Fixed message." }, SENT);
    expect(out.state.status).toBe(kind);
    expect(out).toMatchObject({ keepAttempt: keep, refresh, login });
  });
});

describe("runScenarioSubmission", () => {
  it("posts exactly { requestId, responses } in displayed order with no-store, then refreshes", async () => {
    const h = harness([json(200, OK_BODY)]);
    await h.run();
    expect(h.calls[0].url).toBe(`/api/training/missions/${MISSION}/scenario`);
    expect(h.calls[0].init).toMatchObject({ method: "POST", cache: "no-store" });
    expect(JSON.parse(h.bodies()[0])).toEqual({ requestId: "id-1", responses: SENT });
    expect(h.bodies()[0]).not.toMatch(/xp|correct|status|employee|company/i);
    expect(h.states[0]).toEqual({ status: "pending" });
    expect(h.states.at(-1)?.status).toBe("submitted");
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.attemptRef.current).toBeNull();
  });

  it("does nothing while a scenario is unanswered", async () => {
    const h = harness([json(200, OK_BODY)], { [S1]: 0 });
    await h.run();
    expect(h.calls).toHaveLength(0);
  });

  it.each([
    ["a network failure", async () => { throw new TypeError("Failed to fetch"); }],
    ["429", json(429, { error: "Too many requests." })],
    ["503", json(503, { success: false, outcome: "state_unknown", error: "We could not confirm.", retryable: true })],
    ["500", json(500, { success: false, outcome: "submission_failed", error: "Your progress could not be saved. Nothing was changed." })],
    ["an unexpected 200", json(200, { success: true })],
  ])("after %s, Try again re-sends the identical body with the same request id, even if selections changed", async (_label, first) => {
    const h = harness([first as () => Promise<Response>, json(200, OK_BODY)]);
    await h.run();
    const uncertainState = h.states.at(-1) as ScenarioViewState;
    expect(uncertainState.status).toBe("uncertain");
    expect(h.attemptRef.current?.requestId).toBe("id-1");
    h.selections = { [S1]: 1, [S2]: 0 };
    await retryScenarioSubmission(uncertainState, h.args());
    expect(h.bodies()[1]).toBe(h.bodies()[0]);
    expect(h.createRequestId).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)?.status).toBe("submitted");
  });

  it("Try again does nothing unless the outcome is uncertain and an attempt is kept", async () => {
    const h = harness([json(200, OK_BODY)]);
    await retryScenarioSubmission({ status: "idle" }, h.args());
    await retryScenarioSubmission({ status: "uncertain", message: "x" }, h.args());
    expect(h.calls).toHaveLength(0);
  });

  it.each([
    ["400", json(400, { error: "Please choose a response for every situation and try again." })],
    ["404", json(404, { error: "Not found." })],
    ["409 conflict", json(409, { success: false, outcome: "request_id_conflict", error: "This request could not be applied. Please try again." })],
  ])("after a definitive %s the attempt is dropped, so a changed payload never reuses the id", async (_label, first) => {
    const h = harness([first, json(200, OK_BODY)]);
    await h.run();
    expect(h.attemptRef.current).toBeNull();
    h.selections = { [S1]: 1, [S2]: 1 };
    await h.run();
    expect(JSON.parse(h.bodies()[1]).requestId).toBe("id-2");
  });

  it("already completed refreshes into the completed state without another submission", async () => {
    const h = harness([json(409, { success: false, outcome: "already_completed", error: "You've already completed this scenario." })]);
    await h.run();
    expect(h.states.at(-1)).toEqual({ status: "completed", message: SCENARIO_MESSAGES.completed });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.attemptRef.current).toBeNull();
  });

  it("sends a signed-out employee to login with the scenario as the return destination", async () => {
    const h = harness([json(401, { error: "Unauthorized." })]);
    await h.run();
    expect(h.navigate).toHaveBeenCalledWith(`/login?redirect=${encodeURIComponent(`/scenario/${MISSION}`)}`);
  });
});

describe("ScenarioForm and the feedback", () => {
  it("renders an accessible form, submit disabled until every scenario is answered, and a closed confirmation dialog", () => {
    const markup = renderToStaticMarkup(createElement(ScenarioForm, { missionId: MISSION, scenarios: SCENARIOS, completed: false }));
    expect(markup.match(/<fieldset/g)).toHaveLength(2);
    expect(markup.match(/<legend/g)).toHaveLength(2);
    expect(markup.match(/type="radio"/g)).toHaveLength(5);
    expect(markup.match(/<label[^>]*min-h-11/g)).toHaveLength(5);
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("Answered 0 of 2");
    expect(markup).toMatch(/<button type="submit"[^>]*disabled=""[^>]*aria-describedby="scenario-submit-hint"/);
    expect(markup).toMatch(/<dialog[^>]*aria-labelledby="scenario-confirm-title"[^>]*aria-describedby="scenario-confirm-description"/);
    expect(markup).not.toMatch(/<dialog[^>]*\sopen/);
    expect(markup).toContain("All of your scenario responses will be submitted together.");
    expect(markup).toContain("You can only submit once, and you can&#x27;t change your answers afterwards.");
    expect(markup).toMatch(/<button type="button"[^>]*>Go back and review answers<\/button>/);
    expect(markup).toMatch(/<button type="button"[^>]*disabled=""[^>]*>Confirm submission<\/button>/);
    expect(markup).not.toMatch(/recommended|explanation|\bXP\b|score/i);
  });

  it("a completed scenario shows the confirmation and Back to Today only", () => {
    const markup = renderToStaticMarkup(createElement(ScenarioForm, { missionId: MISSION, scenarios: [], completed: true }));
    expect(markup).toContain("You&#x27;ve completed this scenario.");
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("<form");
    expect(markup).not.toContain("<dialog");
  });

  it("feedback shows each title, the employee's response, the recommended response and the explanation, in words", () => {
    const markup = renderToStaticMarkup(createElement(ScenarioFeedbackList, { scenarios: SCENARIOS, feedback: FEEDBACK }));
    expect(markup).toContain("A spill");
    expect(markup).toContain("A guard is missing");
    expect(markup).toContain("You chose the recommended response.");
    expect(markup).toContain("The recommended response was different.");
    expect(markup).toContain("Your response:</span> Report it");
    expect(markup).toContain("Your response:</span> Ask a colleague");
    expect(markup).toContain("Recommended response:</span> Stop and report");
    expect(markup).toContain("Reporting protects others.");
    expect(markup.match(/<svg[^>]*aria-hidden="true"/g)).toHaveLength(2);
    expect(markup).not.toMatch(/\d+ of \d+|score|passed|failed|\bXP\b/i);
  });

  it("feedback text is rendered as text, never as HTML", () => {
    const feedback = [{ ...FEEDBACK[0], correctResponse: "<b>x</b>", explanation: "<script>alert(1)</script>" }];
    const markup = renderToStaticMarkup(createElement(ScenarioFeedbackList, { scenarios: SCENARIOS, feedback }));
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<b>");
  });
});
