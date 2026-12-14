import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Employee Integration Phase 3: /lesson/[missionId], its loading, error and not-found states, and the
 * retired /lesson index.
 *
 * The session guard and getLessonForMission() are replaced (covered by their Phase 1 tests); AppShell
 * is a plain wrapper; next/navigation's notFound/redirect throw like the real ones; the completion
 * control renders for real with a stub router.
 */

type LessonResult = import("@/types/employee-training").LessonResult;

class NavigationSignal extends Error {
  constructor(readonly kind: "notFound" | "redirect", readonly target?: string) {
    super(kind);
  }
}

const mockState: { calls: string[]; guard: () => Promise<unknown>; lesson: () => Promise<LessonResult> } = {
  calls: [],
  guard: async () => CTX,
  lesson: async () => ({ state: "not_found" }),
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
  getLessonForMission: jest.fn(async (ctx: unknown, missionId: unknown) => {
    mockState.calls.push(`lesson:${JSON.stringify(ctx)}:${String(missionId)}`);
    return mockState.lesson();
  }),
}));

import { getLessonForMission } from "@/services/employee/training-read.service";
import LessonPage from "./page";
import LessonLoading from "./loading";
import LessonError from "./error";
import LessonNotFound from "./not-found";
import LessonIndexPage from "../page";

const CTX = Object.freeze({ profileId: "e1000000-0000-4000-8000-0000000000a1", companyId: "c1000000-0000-4000-8000-0000000000a1" });
const MISSION = "a0000000-0000-4000-8000-000000000001";

function lesson(overrides: Partial<{ title: string; description: string | null; content: string; estimatedMinutes: number | null; completed: boolean; completion: import("@/types/employee-training").CompletionXpValues | null }> = {}): LessonResult {
  return {
    state: "ok",
    lesson: {
      missionId: MISSION,
      title: "Working at height",
      description: "Ladders and harnesses",
      content: "Always check your harness.\n\nNever work alone at height.",
      estimatedMinutes: 4,
      completed: false,
      completion: null,
      ...overrides,
    },
  };
}

async function renderPage(missionId = MISSION) {
  return renderToStaticMarkup(await LessonPage({ params: Promise.resolve({ missionId }) }));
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
  mockState.lesson = async () => lesson();
  jest.clearAllMocks();
});

describe("data flow", () => {
  it("verifies the session first, then reads the lesson with the guard's context and the route's id", async () => {
    await renderPage();
    expect(mockState.calls).toEqual(["guard", `lesson:${JSON.stringify(CTX)}:${MISSION}`]);
  });

  it("lets a guard redirect through without reading the lesson", async () => {
    const redirect = new NavigationSignal("redirect", "/login");
    mockState.guard = async () => { throw redirect; };
    expect(await signalOf(renderPage())).toBe(redirect);
    expect(getLessonForMission).not.toHaveBeenCalled();
  });

  it("lets a service failure reach the error boundary", async () => {
    const failure = new Error("Training could not be loaded.");
    mockState.lesson = async () => { throw failure; };
    await expect(renderPage()).rejects.toBe(failure);
  });

  it("calls notFound() for every inaccessible or invalid mission", async () => {
    mockState.lesson = async () => ({ state: "not_found" });
    const signal = await signalOf(renderPage("not-a-uuid"));
    expect(signal?.kind).toBe("notFound");
  });
});

describe("the lesson", () => {
  it("shows the label, title, description, estimated time, paragraphs and one completion button", async () => {
    const markup = await renderPage();
    expect(markup).toContain(">Lesson<");
    expect(markup).toMatch(/<h1[^>]*>Working at height<\/h1>/);
    expect(markup).toContain("Ladders and harnesses");
    expect(markup).toContain("About 4 min");
    expect(markup).toContain(">Always check your harness.</p>");
    expect(markup).toContain(">Never work alone at height.</p>");
    expect(markup.match(/<button/g)).toHaveLength(1);
    expect(markup).toContain(">Mark lesson as complete<");
  });

  it("omits the description and the estimated time when they are not stored", async () => {
    mockState.lesson = async () => lesson({ description: null, estimatedMinutes: null });
    const markup = await renderPage();
    expect(markup).not.toContain("About ");
    expect(markup).not.toContain("Ladders");
  });

  it("splits paragraphs only on blank lines and keeps single line breaks", async () => {
    mockState.lesson = async () => lesson({ content: "Line one\nLine two\r\n\r\n  \nSecond paragraph" });
    const markup = await renderPage();
    expect(markup).toContain(">Line one\nLine two</p>");
    expect(markup).toContain(">Second paragraph</p>");
  });

  it("renders content and title as text, never as HTML", async () => {
    mockState.lesson = async () => lesson({ title: "<b>Bold</b>", content: "<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>" });
    const markup = await renderPage();
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain("<b>");
    expect(markup).toContain("&lt;script&gt;");
  });

  it("shows a leading learning objective as its own labelled section, above the unchanged body (Task 2D.1)", async () => {
    mockState.lesson = async () => lesson({
      content: "Learning Objective:\n- Inspect a ladder before use.\n\nAlways check your harness.\n\nWorkplace examples:\n- A worker checks the feet.\n\nKey takeaways:\n- Check first.",
    });
    const markup = await renderPage();
    expect(markup).toMatch(/<section aria-labelledby="lesson-objective-title"[^>]*><h2 id="lesson-objective-title"[^>]*>(?:<svg.*?<\/svg>)?Learning Objective<\/h2><ul[^>]*><li[^>]*>Inspect a ladder before use\.<\/li><\/ul><\/section>/);
    expect(markup.indexOf("lesson-objective-title")).toBeLessThan(markup.indexOf(">Always check your harness.</p>"));
    expect(markup).not.toContain("Learning Objective:");
    expect(markup).toContain(">Always check your harness.</p>");
    expect(markup).toContain(">Workplace examples:\n- A worker checks the feet.</p>");
    expect(markup).toContain(">Key takeaways:\n- Check first.</p>");
    expect(markup.match(/<button/g)).toHaveLength(1);
  });

  it("labels several objectives in the plural, one list item each", async () => {
    mockState.lesson = async () => lesson({ content: "Learning Objectives:\r\n- First aim.\r\n- Second aim.\r\n\r\nBody." });
    const markup = await renderPage();
    expect(markup).toMatch(/>Learning Objectives<\/h2>/);
    expect(markup.match(/<li[^>]*>/g)).toHaveLength(2);
    expect(markup).toContain(">First aim.</li>");
    expect(markup).toContain(">Second aim.</li>");
    expect(markup).toContain(">Body.</p>");
  });

  it("older and manual lessons without the leading section render exactly as before", async () => {
    for (const content of [
      "Always check your harness.\n\nNever work alone at height.",
      "Intro first.\n\nLearning Objective:\n- Not leading, so a normal paragraph.",
      "Learning Objective: inline text, not a list.\n\nBody.",
      "Learning objective:\n- Different capitalisation.\n\nBody.",
      "Learning Objective:\n- \n\nBody.",
    ]) {
      mockState.lesson = async () => lesson({ content });
      const markup = await renderPage();
      expect(markup).not.toContain("<section");
      expect(markup).not.toContain("<li");
      for (const paragraph of content.split("\n\n")) expect(markup).toContain(`>${paragraph.trim()}</p>`);
    }
  });

  it("renders objective text as text, never as HTML", async () => {
    mockState.lesson = async () => lesson({ content: "Learning Objective:\n- <img src=x onerror=alert(1)>\n\nBody." });
    const markup = await renderPage();
    expect(markup).not.toContain("<img");
    expect(markup).toContain(">&lt;img src=x onerror=alert(1)&gt;</li>");
  });

  it("an already-completed lesson stays readable, says so, links back to Today and has no button", async () => {
    mockState.lesson = async () => lesson({ completed: true });
    const markup = await renderPage();
    expect(markup).toContain("Always check your harness.");
    expect(markup).toContain("You&#x27;ve completed this lesson.");
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("<button");
  });

  it("content unavailable offers no completion, only Back to Today", async () => {
    mockState.lesson = async () => ({ state: "content_unavailable" });
    const markup = await renderPage();
    expect(markup).toContain("This lesson isn&#x27;t available right now");
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("Mark lesson as complete");
    expect([...markup.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual(["/today"]);
  });

  it("has no demo links, demo copy or XP", async () => {
    for (const completed of [false, true]) {
      mockState.lesson = async () => lesson({ completed });
      const markup = await renderPage();
      for (const text of ["/quick-check", "/scenario", "Takes about 2 minutes", "Step 1", "Key point", "XP"]) expect(markup).not.toContain(text);
    }
    const source = readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    for (const banned of ["policy.service", "getLessonContent", "dangerouslySetInnerHTML", "supabaseAdmin"]) expect(source).not.toContain(banned);
  });
});

describe("XP on a completed lesson (Phase 6)", () => {
  const AWARD = 10;
  const completedWith = (xpEarned: number | null, totalXp: number | null) => {
    mockState.lesson = async () => lesson({ completed: true, completion: { xpEarned, totalXp } });
  };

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
    expect(markup).toContain("You&#x27;ve completed this lesson.");
  });

  it("query parameters cannot influence the values", async () => {
    completedWith(AWARD, 140);
    const props = { params: Promise.resolve({ missionId: MISSION }), searchParams: Promise.resolve({ xp: "9999", xpEarned: "9999", totalXp: "9999" }) };
    expect(renderToStaticMarkup(await LessonPage(props))).not.toContain("9999");
  });
});

describe("loading, error and not-found", () => {
  it("loading announces itself politely", () => {
    const markup = renderToStaticMarkup(createElement(LessonLoading));
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("Loading your lesson");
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
    const error = Object.assign(new Error("secret database detail"), { digest: "digest-456" });
    const markup = renderToStaticMarkup(createElement(LessonError, { error, retry: () => undefined }));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("We couldn&#x27;t load this lesson right now");
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("secret database detail");
    expect(markup).not.toContain("digest-456");
  });

  it("Try again calls retry", () => {
    const retry = jest.fn();
    const button = findButton(LessonError({ error: new Error("x"), retry }));
    expect(button?.props.children).toBe("Try again");
    button?.props.onClick();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("not-found says nothing about ownership and links back to Today", () => {
    const markup = renderToStaticMarkup(createElement(LessonNotFound));
    expect(markup).toContain("We couldn&#x27;t find this lesson");
    expect(markup).toContain('href="/today"');
    for (const word of ["another employee", "belongs", "owner", "permission", "company"]) expect(markup.toLowerCase()).not.toContain(word);
  });
});

describe("the retired /lesson index", () => {
  it("redirects to /today", () => {
    let signal: unknown = null;
    try {
      LessonIndexPage();
    } catch (error) {
      signal = error;
    }
    expect(signal).toBeInstanceOf(NavigationSignal);
    expect((signal as NavigationSignal).target).toBe("/today");
  });

  it("no longer contains the static demo", () => {
    const source = readFileSync(path.join(__dirname, "..", "page.tsx"), "utf8");
    for (const banned of ["getLessonContent", "policy.service", "/quick-check", "Takes about 2 minutes", "AppShell"]) expect(source).not.toContain(banned);
  });
});
