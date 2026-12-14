import { describe, expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** Employee Integration Phase 3: the lesson completion request logic and its control. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }) }));

import {
  LESSON_COMPLETION_MESSAGES,
  interpretLessonCompletionResponse,
  lessonCompletionUrl,
  lessonLoginLocation,
  runLessonCompletion,
  type LessonCompletionViewState,
} from "./lesson-completion";
import { LessonCompletionButton } from "./lesson-completion-button";

const MISSION = "a0000000-0000-4000-8000-000000000001";
const OK_BODY = { success: true, result: { missionId: MISSION, alreadyCompleted: false, replayed: false, completionPercentage: 33.33 } };

function harness(answers: (() => Promise<Response>)[]) {
  const ids = ["id-1", "id-2", "id-3", "id-4"];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = answers.shift();
    if (!next) throw new Error("no answer");
    return next();
  }) as unknown as typeof fetch;
  const states: LessonCompletionViewState[] = [];
  const h = {
    calls,
    states,
    refresh: jest.fn(),
    navigate: jest.fn(),
    requestIdRef: { current: null as string | null },
    pendingRef: { current: false },
    createRequestId: jest.fn(() => ids.shift() as string),
    run: () =>
      runLessonCompletion({
        missionId: MISSION, fetcher, createRequestId: h.createRequestId, requestIdRef: h.requestIdRef, pendingRef: h.pendingRef,
        setState: (state) => states.push(state), refresh: h.refresh, navigate: h.navigate,
      }),
    sentIds: () => calls.map((c) => JSON.parse(String(c.init.body)).requestId),
  };
  return h;
}

const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("interpretLessonCompletionResponse", () => {
  it("a first completion says 'Lesson complete.' and refreshes", () => {
    expect(interpretLessonCompletionResponse(MISSION, 200, OK_BODY)).toEqual({
      tone: "success", message: "Lesson complete.", completed: true, refresh: true, keepRequestId: false, login: false,
    });
  });

  it("an already-completed lesson does not suggest anything new was awarded", () => {
    const out = interpretLessonCompletionResponse(MISSION, 200, { success: true, result: { ...OK_BODY.result, alreadyCompleted: true } });
    expect(out.message).toBe("You've completed this lesson.");
    expect(out.completed).toBe(true);
  });

  it("a replay of the same request is a completion, not a second one", () => {
    const out = interpretLessonCompletionResponse(MISSION, 200, { success: true, result: { ...OK_BODY.result, replayed: true } });
    expect(out).toMatchObject({ completed: true, message: "Lesson complete.", keepRequestId: false });
  });

  it.each([
    ["no success flag", { result: OK_BODY.result }],
    ["another mission", { success: true, result: { ...OK_BODY.result, missionId: "a0000000-0000-4000-8000-000000000002" } }],
    ["a missing alreadyCompleted", { success: true, result: { missionId: MISSION, replayed: false } }],
    ["no body", null],
  ])("an unexpected 200 (%s) is unconfirmed and keeps the request id", (_label, body) => {
    expect(interpretLessonCompletionResponse(MISSION, 200, body)).toMatchObject({ completed: false, keepRequestId: true, refresh: true, tone: "warning" });
  });

  it.each([
    [400, false, false, false],
    [401, false, false, true],
    [403, false, false, false],
    [404, false, true, false],
    [409, false, true, false],
    [429, true, false, false],
    [500, true, false, false],
    [503, true, false, false],
    [418, false, false, false],
  ])("status %i: keepRequestId=%p refresh=%p login=%p", (status, keep, refresh, login) => {
    const out = interpretLessonCompletionResponse(MISSION, status, { success: false, outcome: "x", error: "Fixed message." });
    expect(out).toMatchObject({ keepRequestId: keep, refresh, login, completed: false });
  });

  it("shows the route's short fixed message, but never markup or long text", () => {
    expect(interpretLessonCompletionResponse(MISSION, 409, { error: "This training is not open right now." }).message).toBe("This training is not open right now.");
    expect(interpretLessonCompletionResponse(MISSION, 409, { error: "<img src=x>" }).message).toBe(LESSON_COMPLETION_MESSAGES.refused);
    expect(interpretLessonCompletionResponse(MISSION, 503, { error: "x".repeat(301) }).message).toBe(LESSON_COMPLETION_MESSAGES.retry);
  });

  it("builds the route URL and the login return location", () => {
    expect(lessonCompletionUrl(MISSION)).toBe(`/api/training/missions/${MISSION}/lesson`);
    expect(lessonLoginLocation(MISSION)).toBe(`/login?redirect=${encodeURIComponent(`/lesson/${MISSION}`)}`);
  });
});

describe("runLessonCompletion", () => {
  it("posts only { requestId } with no-store, then refreshes after a confirmed completion", async () => {
    const h = harness([json(200, OK_BODY)]);
    await h.run();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe(`/api/training/missions/${MISSION}/lesson`);
    expect(h.calls[0].init).toMatchObject({ method: "POST", cache: "no-store" });
    expect(JSON.parse(String(h.calls[0].init.body))).toEqual({ requestId: "id-1" });
    expect(h.states).toEqual([
      { status: "pending" },
      { status: "done", tone: "success", message: "Lesson complete.", completed: true, retryable: false },
    ]);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.requestIdRef.current).toBeNull();
  });

  it.each([
    ["a network failure", async () => { throw new TypeError("Failed to fetch"); }],
    ["429", json(429, { error: "Too many requests." })],
    ["503", json(503, { success: false, outcome: "state_unknown", error: "We could not confirm.", retryable: true })],
    ["an unexpected 200", json(200, { success: true })],
  ])("after %s the retry reuses the same request id", async (_label, firstAnswer) => {
    const h = harness([firstAnswer as () => Promise<Response>, json(200, OK_BODY)]);
    await h.run();
    expect(h.states.at(-1)).toMatchObject({ status: "done", completed: false, retryable: true });
    expect(h.requestIdRef.current).toBe("id-1");
    await h.run();
    expect(h.sentIds()).toEqual(["id-1", "id-1"]);
    expect(h.createRequestId).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)).toMatchObject({ completed: true });
  });

  it.each([
    ["400", json(400, { error: "The request is invalid." })],
    ["409", json(409, { success: false, outcome: "request_id_conflict", error: "This request could not be applied. Please try again." })],
    ["404", json(404, { error: "Not found." })],
  ])("after a definitive %s a new attempt gets a fresh request id", async (_label, firstAnswer) => {
    const h = harness([firstAnswer, json(200, OK_BODY)]);
    await h.run();
    expect(h.requestIdRef.current).toBeNull();
    await h.run();
    expect(h.sentIds()).toEqual(["id-1", "id-2"]);
  });

  it("ignores a second call while one is in flight", async () => {
    let release: (response: Response) => void = () => undefined;
    const h = harness([() => new Promise<Response>((resolve) => { release = resolve; })]);
    const firstRun = h.run();
    await h.run();
    expect(h.calls).toHaveLength(1);
    release(new Response(JSON.stringify(OK_BODY), { status: 200 }));
    await firstRun;
    expect(h.calls).toHaveLength(1);
    expect(h.states.filter((s) => s.status === "pending")).toHaveLength(1);
  });

  it("sends a signed-out employee to login with the lesson as the return destination", async () => {
    const h = harness([json(401, { error: "Unauthorized." })]);
    await h.run();
    expect(h.navigate).toHaveBeenCalledWith(`/login?redirect=${encodeURIComponent(`/lesson/${MISSION}`)}`);
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it("never sends or computes XP", async () => {
    const h = harness([json(200, { ...OK_BODY, result: { ...OK_BODY.result, xpAwarded: 10 } })]);
    await h.run();
    expect(String(h.calls[0].init.body)).not.toMatch(/xp/i);
    expect(JSON.stringify(h.states)).not.toMatch(/xp/i);
  });
});

describe("LessonCompletionButton", () => {
  it("offers 'Mark lesson as complete' with an accessible status region", () => {
    const markup = renderToStaticMarkup(createElement(LessonCompletionButton, { missionId: MISSION, completed: false }));
    expect(markup).toContain(">Mark lesson as complete<");
    expect(markup).toContain('type="button"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).not.toMatch(/\sdisabled=""/);
    expect(markup).toContain('aria-busy="false"');
  });

  it("an already-completed lesson shows the confirmation and Back to Today, and no button", () => {
    const markup = renderToStaticMarkup(createElement(LessonCompletionButton, { missionId: MISSION, completed: true }));
    expect(markup).toContain("You&#x27;ve completed this lesson.");
    expect(markup).toContain('href="/today"');
    expect(markup).toContain(">Back to Today<");
    expect(markup).not.toContain("<button");
    expect(markup).not.toMatch(/xp/i);
  });
});

// ---------------------------------------------------------------------------
// Phase 4 (D5): the shared request helpers, and the lesson flow unchanged on top of them
// ---------------------------------------------------------------------------

import { field, readJson, serverMessage } from "./training-request";

describe("shared training request helpers", () => {
  it("field reads only plain objects", () => {
    expect(field({ a: 1 }, "a")).toBe(1);
    expect(field({ a: 1 }, "b")).toBeUndefined();
    expect(field([1], "0")).toBeUndefined();
    expect(field(null, "a")).toBeUndefined();
    expect(field("a", "length")).toBeUndefined();
  });

  it("serverMessage keeps only short plain messages", () => {
    expect(serverMessage({ error: "Fixed." }, "fallback")).toBe("Fixed.");
    expect(serverMessage({ error: "" }, "fallback")).toBe("fallback");
    expect(serverMessage({ error: "<b>x</b>" }, "fallback")).toBe("fallback");
    expect(serverMessage({ error: "x".repeat(301) }, "fallback")).toBe("fallback");
    expect(serverMessage({ error: 5 }, "fallback")).toBe("fallback");
  });

  it("readJson returns null for a body that is not JSON", async () => {
    expect(await readJson(new Response("{\"a\":1}"))).toEqual({ a: 1 });
    expect(await readJson(new Response("not json"))).toBeNull();
    expect(await readJson(new Response(null, { status: 204 }))).toBeNull();
  });
});

describe("lesson completion regression after the helper extraction (Phase 3 behaviour unchanged)", () => {
  it("reuses the request id after an uncertain outcome and completes on the retry", async () => {
    const h = harness([json(503, { error: "Retry." }), json(200, OK_BODY)]);
    await h.run();
    expect(h.states.at(-1)).toEqual({ status: "done", tone: "warning", message: "Retry.", completed: false, retryable: true });
    await h.run();
    expect(h.sentIds()).toEqual(["id-1", "id-1"]);
    expect(h.states.at(-1)).toEqual({ status: "done", tone: "success", message: "Lesson complete.", completed: true, retryable: false });
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it("an already-completed lesson still reads 'You've completed this lesson.'", async () => {
    const h = harness([json(200, { success: true, result: { ...OK_BODY.result, alreadyCompleted: true } })]);
    await h.run();
    expect(h.states.at(-1)).toMatchObject({ message: "You've completed this lesson.", completed: true });
  });

  it("a 409 still shows the route's own fixed message and refreshes", async () => {
    const h = harness([json(409, { success: false, outcome: "campaign_not_open", error: "This training is not open right now." })]);
    await h.run();
    expect(h.states.at(-1)).toMatchObject({ message: "This training is not open right now.", completed: false, retryable: false });
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it("a 401 still sends the employee to login with the lesson as the return destination", async () => {
    const h = harness([json(401, { error: "Unauthorized." })]);
    await h.run();
    expect(h.navigate).toHaveBeenCalledWith(`/login?redirect=${encodeURIComponent(`/lesson/${MISSION}`)}`);
  });

  it("a body that is not JSON on a 200 is still unconfirmed and keeps the id", async () => {
    const h = harness([async () => new Response("<html>", { status: 200 })]);
    await h.run();
    expect(h.states.at(-1)).toMatchObject({ completed: false, retryable: true, message: LESSON_COMPLETION_MESSAGES.unconfirmed });
    expect(h.requestIdRef.current).toBe("id-1");
  });
});
