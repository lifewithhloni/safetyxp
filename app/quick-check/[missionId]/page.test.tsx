import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Employee Integration Phase 4: /quick-check/[missionId], its loading, error and not-found states, and
 * the retired /quick-check index.
 *
 * The session guard and getQuizForMission() are replaced (covered by their Phase 1 tests); AppShell is a
 * plain wrapper; notFound/redirect throw like the real ones; the quiz form renders for real.
 */

type QuizResult = import("@/types/employee-training").QuizResult;

class NavigationSignal extends Error {
  constructor(readonly kind: "notFound" | "redirect", readonly target?: string) {
    super(kind);
  }
}

const mockState: { calls: string[]; guard: () => Promise<unknown>; quiz: () => Promise<QuizResult> } = {
  calls: [],
  guard: async () => CTX,
  quiz: async () => ({ state: "not_found" }),
};

jest.mock("server-only", () => ({}));
jest.mock("next/navigation", () => ({
  notFound: jest.fn(() => { throw new NavigationSignal("notFound"); }),
  redirect: jest.fn((target: string) => { throw new NavigationSignal("redirect", target); }),
  useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }),
}));
jest.mock("@/components/layout/app-shell", () => ({
  AppShell: ({ children, title }: { children: ReactNode; title: string }) => createElement("div", { "data-shell": title }, children),
}));
jest.mock("@/lib/auth/employee-session", () => ({
  requireEmployeePage: jest.fn(async () => {
    mockState.calls.push("guard");
    return mockState.guard();
  }),
}));
jest.mock("@/services/employee/training-read.service", () => ({
  getQuizForMission: jest.fn(async (ctx: unknown, missionId: unknown) => {
    mockState.calls.push(`quiz:${JSON.stringify(ctx)}:${String(missionId)}`);
    return mockState.quiz();
  }),
}));

import { getQuizForMission } from "@/services/employee/training-read.service";
import QuickCheckPage from "./page";
import QuickCheckLoading from "./loading";
import QuickCheckError from "./error";
import QuickCheckNotFound from "./not-found";
import QuickCheckIndexPage from "../page";

const CTX = Object.freeze({ profileId: "e1000000-0000-4000-8000-0000000000a1", companyId: "c1000000-0000-4000-8000-0000000000a1" });
const MISSION = "a0000000-0000-4000-8000-000000000002";
const Q1 = "b0000000-0000-4000-8000-000000000001";
const Q2 = "b0000000-0000-4000-8000-000000000002";
const ROOT = path.resolve(__dirname, "..", "..", "..");

function quiz(overrides: Partial<{ minimumQuizScore: number }> = {}): QuizResult {
  return {
    state: "ok",
    quiz: {
      missionId: MISSION,
      minimumQuizScore: overrides.minimumQuizScore ?? 80,
      questions: [
        { id: Q1, question: "What do you do first?", options: ["Stop work", "Carry on"] },
        { id: Q2, question: "Who do you tell?", options: ["Nobody", "Your supervisor", "A friend"] },
      ],
    },
  };
}

async function renderPage(missionId = MISSION) {
  return renderToStaticMarkup(await QuickCheckPage({ params: Promise.resolve({ missionId }) }));
}

async function signalOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof NavigationSignal) return error;
    throw error;
  }
  return null;
}

beforeEach(() => {
  mockState.calls = [];
  mockState.guard = async () => CTX;
  mockState.quiz = async () => quiz();
  jest.clearAllMocks();
});

describe("data flow", () => {
  it("verifies the session first, then reads the quiz with the guard's context and the route's id", async () => {
    await renderPage();
    expect(mockState.calls).toEqual(["guard", `quiz:${JSON.stringify(CTX)}:${MISSION}`]);
  });

  it("lets a guard redirect through without reading the quiz", async () => {
    const redirect = new NavigationSignal("redirect", "/login");
    mockState.guard = async () => { throw redirect; };
    expect(await signalOf(renderPage())).toBe(redirect);
    expect(getQuizForMission).not.toHaveBeenCalled();
  });

  it("lets a service failure reach the error boundary", async () => {
    const failure = new Error("Training could not be loaded.");
    mockState.quiz = async () => { throw failure; };
    await expect(renderPage()).rejects.toBe(failure);
  });

  it("calls notFound() for every inaccessible or invalid mission", async () => {
    mockState.quiz = async () => ({ state: "not_found" });
    expect((await signalOf(renderPage("not-a-uuid")))?.kind).toBe("notFound");
  });
});

describe("the knowledge check", () => {
  it("shows the label, heading, pass mark and every question with its options as native radios, in order", async () => {
    const markup = await renderPage();
    expect(markup).toMatch(/<h1[^>]*>Knowledge check<\/h1>/);
    expect(markup).toContain("You need 80% to pass.");
    expect(markup.match(/<fieldset/g)).toHaveLength(2);
    expect(markup.match(/<legend/g)).toHaveLength(2);
    expect(markup.match(/type="radio"/g)).toHaveLength(5);
    expect(markup.indexOf("What do you do first?")).toBeLessThan(markup.indexOf("Who do you tell?"));
    expect(markup.indexOf("Nobody")).toBeLessThan(markup.indexOf("Your supervisor"));
    expect(markup).toContain("Answered 0 of 2");
    expect(markup).toContain("Answer every question to submit.");
    expect(markup).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>[^]*Submit answers/);
  });

  it("shows a fractional pass mark as stored", async () => {
    mockState.quiz = async () => quiz({ minimumQuizScore: 66.67 });
    expect(await renderPage()).toContain("You need 66.67% to pass.");
  });

  it("has no answer key, correctness or explanations before a pass", async () => {
    const markup = await renderPage();
    for (const word of ["correct", "Correct", "explanation", "isCorrect", "Incorrect", "XP"]) expect(markup).not.toContain(word);
  });

  it("renders question and option text as text, never as HTML", async () => {
    mockState.quiz = async () => ({
      state: "ok",
      quiz: { missionId: MISSION, minimumQuizScore: 80, questions: [{ id: Q1, question: "<script>alert(1)</script>", options: ["<img src=x onerror=alert(2)>", "B"] }] },
    });
    const markup = await renderPage();
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;script&gt;");
  });

  it("a completed knowledge check shows the confirmation and Back to Today, with no questions or form", async () => {
    mockState.quiz = async () => ({ state: "completed", completion: { xpEarned: null, totalXp: null } });
    const markup = await renderPage();
    expect(markup).toContain("You&#x27;ve passed this knowledge check.");
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("<form");
    expect(markup).not.toContain("<fieldset");
    expect(markup).not.toContain("to pass.");
  });

  it("content unavailable offers no form, only Back to Today", async () => {
    mockState.quiz = async () => ({ state: "content_unavailable" });
    const markup = await renderPage();
    expect(markup).toContain("This knowledge check isn&#x27;t available right now");
    expect(markup).not.toContain("<form");
    expect([...markup.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual(["/today"]);
  });

  it("has no demo links or copy", async () => {
    const markup = await renderPage();
    for (const text of ["/scenario", "Step 2", "Choose the best answer", "/lesson"]) expect(markup).not.toContain(text);
  });
});

describe("XP on a completed knowledge check (Phase 6)", () => {
  const AWARD = 30;
  const completedWith = (xpEarned: number | null, totalXp: number | null) => {
    mockState.quiz = async () => ({ state: "completed", completion: { xpEarned, totalXp } });
  };

  it("a quiz that is not passed (first visit or after a failed attempt) shows no XP and keeps the form", async () => {
    const markup = await renderPage();
    expect(markup).not.toMatch(/\bXP\b/);
    expect(markup).toContain("<form");
    expect(markup).toContain("Submit answers");
  });

  it("shows the stored values once, in factual wording, announced politely", async () => {
    completedWith(AWARD, 140);
    const markup = await renderPage();
    expect(markup.split(`XP for this activity: ${AWARD}`)).toHaveLength(2);
    expect(markup.split("Your total XP: 140")).toHaveLength(2);
    expect(markup).toMatch(/role="status" aria-live="polite"><div[^>]*><p[^>]*>XP for this activity/);
    expect(markup).not.toMatch(/just earned|you earned|level|streak/i);
    expect(markup).toContain('href="/today"');
    expect(await renderPage()).toBe(markup);
  });

  it("omits each value independently and keeps the completed state when neither is known", async () => {
    completedWith(null, 140);
    expect(await renderPage()).not.toContain("XP for this activity");
    completedWith(AWARD, null);
    expect(await renderPage()).not.toContain("Your total XP");
    completedWith(null, null);
    const markup = await renderPage();
    expect(markup).not.toMatch(/\bXP\b/);
    expect(markup).toContain("You&#x27;ve passed this knowledge check.");
  });

  it("query parameters cannot influence the values", async () => {
    completedWith(AWARD, 140);
    const props = { params: Promise.resolve({ missionId: MISSION }), searchParams: Promise.resolve({ xp: "9999", xpEarned: "9999", totalXp: "9999" }) };
    expect(renderToStaticMarkup(await QuickCheckPage(props))).not.toContain("9999");
  });
});

describe("loading, error and not-found", () => {
  it("loading announces itself politely", () => {
    const markup = renderToStaticMarkup(createElement(QuickCheckLoading));
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("Loading your knowledge check");
  });

  function findButton(node: ReactNode): ReactElement<{ onClick: () => void; children: ReactNode }> | null {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findButton(child);
        if (found) return found;
      }
      return null;
    }
    if (!isValidElement(node)) return null;
    const element = node as ReactElement<{ children?: ReactNode }>;
    if (element.type === "button") return element as ReactElement<{ onClick: () => void; children: ReactNode }>;
    return findButton(element.props.children);
  }

  it("the error state is a fixed alert with Back to Today, never the error's message or digest", () => {
    const error = Object.assign(new Error("secret database detail"), { digest: "digest-789" });
    const markup = renderToStaticMarkup(createElement(QuickCheckError, { error, retry: () => undefined }));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("secret database detail");
    expect(markup).not.toContain("digest-789");
  });

  it("Try again calls retry", () => {
    const retry = jest.fn();
    const button = findButton(QuickCheckError({ error: new Error("x"), retry }));
    expect(button?.props.children).toBe("Try again");
    button?.props.onClick();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("not-found says nothing about ownership and links back to Today", () => {
    const markup = renderToStaticMarkup(createElement(QuickCheckNotFound));
    expect(markup).toContain("We couldn&#x27;t find this knowledge check");
    expect(markup).toContain('href="/today"');
    for (const word of ["another employee", "belongs", "owner", "permission", "company"]) expect(markup.toLowerCase()).not.toContain(word);
  });
});

describe("the retired /quick-check demo", () => {
  it("redirects to /today", () => {
    let signal: unknown = null;
    try {
      QuickCheckIndexPage();
    } catch (error) {
      signal = error;
    }
    expect((signal as NavigationSignal).target).toBe("/today");
  });

  it("no longer contains the demo, whose form and service are deleted", () => {
    const source = readFileSync(path.join(__dirname, "..", "page.tsx"), "utf8");
    for (const banned of ["QuizForm", "forms/quiz-form", "use client", "/scenario", "AppShell"]) expect(source).not.toContain(banned);
    expect(existsSync(path.join(ROOT, "components/forms/quiz-form.tsx"))).toBe(false);
    expect(existsSync(path.join(ROOT, "services/quiz.service.ts"))).toBe(false);
    expect(existsSync(path.join(ROOT, "components/learning/quiz-card.tsx"))).toBe(true);
  });
});
