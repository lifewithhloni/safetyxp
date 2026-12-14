import { describe, expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** Employee Integration Phase 4: the quiz submission logic, the form and the passing feedback list. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }) }));

import {
  QUIZ_MESSAGES,
  buildQuizAnswers,
  failedMessage,
  interpretQuizResponse,
  passedMessage,
  quizLoginLocation,
  quizSubmissionUrl,
  runQuizSubmission,
  type QuizAttempt,
  type QuizViewState,
} from "./quiz-submission";
import { QuizForm, QuizPassFeedbackList } from "./quiz-form";
import type { QuizQuestionView } from "@/types/employee-training";

const MISSION = "a0000000-0000-4000-8000-000000000002";
const Q1 = "b0000000-0000-4000-8000-000000000001";
const Q2 = "b0000000-0000-4000-8000-000000000002";
const QUESTIONS: QuizQuestionView[] = [
  { id: Q1, question: "What do you do first?", options: ["Stop work", "Carry on"] },
  { id: Q2, question: "Who do you tell?", options: ["Nobody", "Your supervisor", "A friend"] },
];
const SELECTIONS = { [Q2]: 1, [Q1]: 0 };
const SENT = [{ questionId: Q1, selectedOptionIndex: 0 }, { questionId: Q2, selectedOptionIndex: 1 }];
const FEEDBACK = [
  { questionId: Q1, selectedOptionIndex: 0, isCorrect: true, correctAnswer: "Stop work", correctOptionIndex: 0, explanation: "Stopping prevents harm." },
  { questionId: Q2, selectedOptionIndex: 1, isCorrect: true, correctAnswer: "Your supervisor", correctOptionIndex: 1, explanation: null },
];
const RESULT = { missionId: MISSION, passed: true, score: 100, minimumScore: 80, correctCount: 2, questionCount: 2, attempt: 1, replayed: false, completionPercentage: 66.67 };
const PASS_BODY = { success: true, result: { ...RESULT, feedback: FEEDBACK } };
const FAIL_BODY = { success: true, result: { ...RESULT, passed: false, score: 50, correctCount: 1, attempt: 2 } };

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
  const states: QuizViewState[] = [];
  const h = {
    calls,
    states,
    selections: { ...selections },
    refresh: jest.fn(),
    navigate: jest.fn(),
    clear: jest.fn(() => { h.selections = {}; }),
    attemptRef: { current: null as QuizAttempt | null },
    pendingRef: { current: false },
    createRequestId: jest.fn(() => ids.shift() as string),
    run: () =>
      runQuizSubmission({
        missionId: MISSION, questions: QUESTIONS, selections: h.selections, fetcher, createRequestId: h.createRequestId,
        attemptRef: h.attemptRef, pendingRef: h.pendingRef, setState: (state) => states.push(state), clearSelections: h.clear,
        refresh: h.refresh, navigate: h.navigate,
      }),
    bodies: () => calls.map((c) => String(c.init.body)),
  };
  return h;
}

describe("building the answers", () => {
  it("builds the answers in displayed question order, whatever order they were chosen in", () => {
    expect(buildQuizAnswers(QUESTIONS, SELECTIONS)).toEqual(SENT);
  });

  it("returns null while any question is unanswered or a selection is out of range", () => {
    expect(buildQuizAnswers(QUESTIONS, { [Q1]: 0 })).toBeNull();
    expect(buildQuizAnswers(QUESTIONS, { [Q1]: 0, [Q2]: 3 })).toBeNull();
    expect(buildQuizAnswers([], {})).toBeNull();
  });

  it("builds the route URL and the login return location", () => {
    expect(quizSubmissionUrl(MISSION)).toBe(`/api/training/missions/${MISSION}/quiz`);
    expect(quizLoginLocation(MISSION)).toBe(`/login?redirect=${encodeURIComponent(`/quick-check/${MISSION}`)}`);
  });
});

describe("interpretQuizResponse", () => {
  it("a pass shows the score and the rebuilt feedback, and refreshes", () => {
    const out = interpretQuizResponse(MISSION, 200, PASS_BODY, SENT);
    expect(out.state).toEqual({ status: "passed", message: "Knowledge check passed. You scored 100%.", feedback: FEEDBACK });
    expect(out).toMatchObject({ refresh: true, keepAttempt: false, clearSelections: false });
    expect(JSON.stringify(out)).not.toMatch(/xpAwarded|\bXP\b/i);
  });

  it("a failure shows only the score, count and pass mark, and clears the selections", () => {
    const out = interpretQuizResponse(MISSION, 200, FAIL_BODY, SENT);
    expect(out.state).toEqual({ status: "failed", message: "Not passed yet. You scored 50% (1 of 2). You need 80% to pass." });
    expect(out).toMatchObject({ clearSelections: true, keepAttempt: false, refresh: false });
    expect(JSON.stringify(out)).not.toMatch(/correct answer|explanation|Stop work|isCorrect/i);
  });

  it("formats fractional scores as stored", () => {
    expect(failedMessage(33.33, 1, 3, 66.67)).toBe("Not passed yet. You scored 33.33% (1 of 3). You need 66.67% to pass.");
    expect(passedMessage(66.67)).toBe("Knowledge check passed. You scored 66.67%.");
  });

  it("never trusts or shows feedback that arrives with a failed result", () => {
    const out = interpretQuizResponse(MISSION, 200, { success: true, result: { ...FAIL_BODY.result, feedback: FEEDBACK } }, SENT);
    expect(out.state.status).toBe("uncertain");
    expect(out.keepAttempt).toBe(true);
    expect(JSON.stringify(out)).not.toContain("Stopping prevents harm.");
  });

  it.each([
    ["no success flag", { result: PASS_BODY.result }],
    ["another mission", { success: true, result: { ...PASS_BODY.result, missionId: "a0000000-0000-4000-8000-0000000000ff" } }],
    ["a pass without feedback", { success: true, result: RESULT }],
    ["feedback with an extra key", { success: true, result: { ...RESULT, feedback: [{ ...FEEDBACK[0], source: "x" }, FEEDBACK[1]] } }],
    ["feedback for another question", { success: true, result: { ...RESULT, feedback: [{ ...FEEDBACK[0], questionId: "b0000000-0000-4000-8000-0000000000ff" }, FEEDBACK[1]] } }],
    ["feedback with another selected option", { success: true, result: { ...RESULT, feedback: [{ ...FEEDBACK[0], selectedOptionIndex: 1 }, FEEDBACK[1]] } }],
    ["a missing score", { success: true, result: { ...PASS_BODY.result, score: undefined } }],
    ["more correct than questions", { success: true, result: { ...FAIL_BODY.result, correctCount: 3 } }],
    ["no body", null],
  ])("an unexpected 200 (%s) is uncertain and keeps the attempt", (_label, body) => {
    const out = interpretQuizResponse(MISSION, 200, body, SENT);
    expect(out.state.status).toBe("uncertain");
    expect(out).toMatchObject({ keepAttempt: true, clearSelections: false });
  });

  it("already completed shows the completed state and refreshes", () => {
    const out = interpretQuizResponse(MISSION, 409, { success: false, outcome: "already_completed", error: "You've already passed this knowledge check." }, SENT);
    expect(out.state).toEqual({ status: "completed", message: QUIZ_MESSAGES.completed });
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
    const out = interpretQuizResponse(MISSION, status, { success: false, outcome: "x", error: "Fixed message." }, SENT);
    expect(out.state.status).toBe(kind);
    expect(out).toMatchObject({ keepAttempt: keep, refresh, login, clearSelections: false });
  });
});

describe("runQuizSubmission", () => {
  it("posts exactly { requestId, answers } in displayed order with no-store", async () => {
    const h = harness([json(200, PASS_BODY)]);
    await h.run();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe(`/api/training/missions/${MISSION}/quiz`);
    expect(h.calls[0].init).toMatchObject({ method: "POST", cache: "no-store" });
    expect(JSON.parse(h.bodies()[0])).toEqual({ requestId: "id-1", answers: SENT });
    expect(h.bodies()[0]).not.toMatch(/xp|score|passed|employee|company/i);
    expect(h.states[0]).toEqual({ status: "pending" });
    expect(h.states.at(-1)?.status).toBe("passed");
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.attemptRef.current).toBeNull();
  });

  it("does nothing while a question is unanswered", async () => {
    const h = harness([json(200, PASS_BODY)], { [Q1]: 0 });
    await h.run();
    expect(h.calls).toHaveLength(0);
    expect(h.createRequestId).not.toHaveBeenCalled();
  });

  it.each([
    ["a network failure", async () => { throw new TypeError("Failed to fetch"); }],
    ["429", json(429, { error: "Too many requests." })],
    ["503", json(503, { success: false, outcome: "state_unknown", error: "We could not confirm.", retryable: true })],
    ["500", json(500, { success: false, outcome: "submission_failed", error: "Your progress could not be saved. Nothing was changed." })],
    ["an unexpected 200", json(200, { success: true })],
  ])("after %s the retry re-sends the identical body with the same request id, even if selections changed", async (_label, first) => {
    const h = harness([first as () => Promise<Response>, json(200, PASS_BODY)]);
    await h.run();
    expect(h.states.at(-1)?.status).toBe("uncertain");
    expect(h.attemptRef.current?.requestId).toBe("id-1");
    h.selections = { [Q1]: 1, [Q2]: 2 };
    await h.run();
    expect(h.bodies()[1]).toBe(h.bodies()[0]);
    expect(h.createRequestId).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)?.status).toBe("passed");
  });

  it("after a definitive failure: selections cleared, next attempt gets a fresh id and the new answers", async () => {
    const h = harness([json(200, FAIL_BODY), json(200, PASS_BODY)]);
    await h.run();
    expect(h.clear).toHaveBeenCalledTimes(1);
    expect(h.attemptRef.current).toBeNull();
    expect(h.states.at(-1)?.status).toBe("failed");
    h.selections = { ...SELECTIONS };
    await h.run();
    expect(JSON.parse(h.bodies()[1]).requestId).toBe("id-2");
  });

  it.each([
    ["400", json(400, { error: "Please answer every question and try again." })],
    ["404", json(404, { error: "Not found." })],
    ["409 conflict", json(409, { success: false, outcome: "request_id_conflict", error: "This request could not be applied. Please try again." })],
  ])("after a definitive %s the next attempt gets a fresh id; selections are kept", async (_label, first) => {
    const h = harness([first, json(200, PASS_BODY)]);
    await h.run();
    expect(h.attemptRef.current).toBeNull();
    expect(h.clear).not.toHaveBeenCalled();
    await h.run();
    expect(JSON.parse(h.bodies()[1]).requestId).toBe("id-2");
  });

  it("ignores a second call while one is in flight", async () => {
    let release: (response: Response) => void = () => undefined;
    const h = harness([() => new Promise<Response>((resolve) => { release = resolve; })]);
    const first = h.run();
    await h.run();
    expect(h.calls).toHaveLength(1);
    release(new Response(JSON.stringify(PASS_BODY), { status: 200 }));
    await first;
    expect(h.calls).toHaveLength(1);
  });

  it("already completed refreshes into the completed state without another attempt", async () => {
    const h = harness([json(409, { success: false, outcome: "already_completed", error: "You've already passed this knowledge check." })]);
    await h.run();
    expect(h.states.at(-1)).toEqual({ status: "completed", message: QUIZ_MESSAGES.completed });
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.attemptRef.current).toBeNull();
  });

  it("sends a signed-out employee to login with the knowledge check as the return destination", async () => {
    const h = harness([json(401, { error: "Unauthorized." })]);
    await h.run();
    expect(h.navigate).toHaveBeenCalledWith(`/login?redirect=${encodeURIComponent(`/quick-check/${MISSION}`)}`);
  });
});

describe("QuizForm and the passing feedback", () => {
  it("renders an accessible form with the submit button disabled until every question is answered", () => {
    const markup = renderToStaticMarkup(createElement(QuizForm, { missionId: MISSION, questions: QUESTIONS, minimumQuizScore: 80, completed: false }));
    expect(markup.match(/<fieldset/g)).toHaveLength(2);
    expect(markup.match(/<legend/g)).toHaveLength(2);
    expect(markup.match(/type="radio"/g)).toHaveLength(5);
    expect(markup.match(/<label[^>]*min-h-11/g)).toHaveLength(5);
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("Answered 0 of 2");
    expect(markup).toMatch(/<button type="submit"[^>]*disabled=""[^>]*aria-describedby="quiz-submit-hint"/);
    expect(markup).toContain('id="quiz-submit-hint"');
    expect(markup).not.toMatch(/correct|explanation|XP/i);
  });

  it("a completed knowledge check shows the confirmation and Back to Today only", () => {
    const markup = renderToStaticMarkup(createElement(QuizForm, { missionId: MISSION, questions: [], minimumQuizScore: null, completed: true }));
    expect(markup).toContain("You&#x27;ve passed this knowledge check.");
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("<form");
  });

  it("passing feedback shows the employee's answer, the correct answer and the explanation, in words", () => {
    const feedback = [FEEDBACK[0], { ...FEEDBACK[1], selectedOptionIndex: 2, isCorrect: false }];
    const markup = renderToStaticMarkup(createElement(QuizPassFeedbackList, { questions: QUESTIONS, feedback }));
    expect(markup).toContain("What do you do first?");
    expect(markup).toContain("Correct.");
    expect(markup).toContain("Incorrect.");
    expect(markup).toContain("Your answer: Stop work");
    expect(markup).toContain("Your answer: A friend");
    expect(markup).toContain("Correct answer:");
    expect(markup).toContain("Your supervisor");
    expect(markup).toContain("Stopping prevents harm.");
    expect(markup.match(/<svg[^>]*aria-hidden="true"/g)).toHaveLength(2);
  });

  it("feedback text is rendered as text, never as HTML", () => {
    const feedback = [{ ...FEEDBACK[0], correctAnswer: "<b>x</b>", explanation: "<script>alert(1)</script>" }];
    const markup = renderToStaticMarkup(createElement(QuizPassFeedbackList, { questions: QUESTIONS, feedback }));
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<b>");
  });
});
