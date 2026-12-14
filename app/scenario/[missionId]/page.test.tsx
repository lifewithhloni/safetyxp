import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Employee Integration Phase 5: /scenario/[missionId], its loading, error and not-found states, and the
 * retired /scenario index.
 *
 * The session guard and getScenarioForMission() are replaced (covered by their Phase 1 tests); AppShell
 * is a plain wrapper; notFound/redirect throw like the real ones; the scenario form renders for real.
 */

type ScenarioResult = import("@/types/employee-training").ScenarioResult;

class NavigationSignal extends Error {
  constructor(readonly kind: "notFound" | "redirect", readonly target?: string) {
    super(kind);
  }
}

const mockState: { calls: string[]; guard: () => Promise<unknown>; scenario: () => Promise<ScenarioResult> } = {
  calls: [],
  guard: async () => CTX,
  scenario: async () => ({ state: "not_found" }),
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
  getScenarioForMission: jest.fn(async (ctx: unknown, missionId: unknown) => {
    mockState.calls.push(`scenario:${JSON.stringify(ctx)}:${String(missionId)}`);
    return mockState.scenario();
  }),
}));

import { getScenarioForMission } from "@/services/employee/training-read.service";
import ScenarioPage from "./page";
import ScenarioLoading from "./loading";
import ScenarioError from "./error";
import ScenarioNotFound from "./not-found";
import ScenarioIndexPage from "../page";

const CTX = Object.freeze({ profileId: "e1000000-0000-4000-8000-0000000000a1", companyId: "c1000000-0000-4000-8000-0000000000a1" });
const MISSION = "a0000000-0000-4000-8000-000000000003";
const S1 = "5c000000-0000-4000-8000-000000000001";
const S2 = "5c000000-0000-4000-8000-000000000002";
const ROOT = path.resolve(__dirname, "..", "..", "..");

function scenarios(): ScenarioResult {
  return {
    state: "ok",
    scenario: {
      missionId: MISSION,
      scenarios: [
        { id: S1, title: "A spill", situation: "Oil on the walkway.\n\nPeople are walking past.", options: ["Report it", "Walk around it"] },
        { id: S2, title: "A guard is missing", situation: "The machine guard is off.", options: ["Run the machine", "Stop and report", "Ask a colleague"] },
      ],
    },
  };
}

async function renderPage(missionId = MISSION) {
  return renderToStaticMarkup(await ScenarioPage({ params: Promise.resolve({ missionId }) }));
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
  mockState.scenario = async () => scenarios();
  jest.clearAllMocks();
});

describe("data flow", () => {
  it("verifies the session first, then reads the scenarios with the guard's context and the route's id", async () => {
    await renderPage();
    expect(mockState.calls).toEqual(["guard", `scenario:${JSON.stringify(CTX)}:${MISSION}`]);
  });

  it("lets a guard redirect through without reading the scenarios", async () => {
    const redirect = new NavigationSignal("redirect", "/login");
    mockState.guard = async () => { throw redirect; };
    expect(await signalOf(renderPage())).toBe(redirect);
    expect(getScenarioForMission).not.toHaveBeenCalled();
  });

  it("lets a service failure reach the error boundary", async () => {
    const failure = new Error("Training could not be loaded.");
    mockState.scenario = async () => { throw failure; };
    await expect(renderPage()).rejects.toBe(failure);
  });

  it("calls notFound() for every inaccessible or invalid mission", async () => {
    mockState.scenario = async () => ({ state: "not_found" });
    expect((await signalOf(renderPage("not-a-uuid")))?.kind).toBe("notFound");
  });
});

describe("the scenarios", () => {
  it("shows the label, heading, the one-time notice and every scenario with its options as native radios, in order", async () => {
    const markup = await renderPage();
    expect(markup).toContain(">Scenario<");
    expect(markup).toMatch(/<h1[^>]*>What would you do\?<\/h1>/);
    expect(markup).toContain("You can submit once, and you can&#x27;t change your answers afterwards.");
    expect(markup.match(/<fieldset/g)).toHaveLength(2);
    expect(markup).toMatch(/<legend[^>]*>A spill<\/legend>/);
    expect(markup.match(/type="radio"/g)).toHaveLength(5);
    expect(markup.indexOf("A spill")).toBeLessThan(markup.indexOf("A guard is missing"));
    expect(markup.indexOf("Run the machine")).toBeLessThan(markup.indexOf("Stop and report"));
    expect(markup).toContain(">Oil on the walkway.</p>");
    expect(markup).toContain(">People are walking past.</p>");
    expect(markup).toContain("Answered 0 of 2");
    expect(markup).toContain("Choose a response for every situation to submit.");
    expect(markup).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>[^]*Submit responses/);
  });

  it("has no answer key, recommended response, explanation, score or XP before submission", async () => {
    const markup = await renderPage();
    for (const word of ["recommended", "Recommended", "explanation", "isCorrect", "correct", "XP", "score", "passed"]) expect(markup).not.toContain(word);
  });

  it("renders the confirmation dialog closed, with an accessible name and description", async () => {
    const markup = await renderPage();
    expect(markup).toMatch(/<dialog[^>]*aria-labelledby="scenario-confirm-title"[^>]*aria-describedby="scenario-confirm-description"/);
    expect(markup).not.toMatch(/<dialog[^>]*\sopen/);
    expect(markup).toContain("Confirm submission");
    expect(markup).toContain("Go back and review answers");
  });

  it("renders scenario text as text, never as HTML", async () => {
    mockState.scenario = async () => ({
      state: "ok",
      scenario: { missionId: MISSION, scenarios: [{ id: S1, title: "<b>t</b>", situation: "<script>alert(1)</script>", options: ["<img src=x onerror=alert(2)>", "B"] }] },
    });
    const markup = await renderPage();
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain("<b>");
    expect(markup).toContain("&lt;script&gt;");
  });

  it("a completed scenario shows the confirmation and Back to Today, with no form", async () => {
    mockState.scenario = async () => ({ state: "completed", completion: { xpEarned: null, totalXp: null } });
    const markup = await renderPage();
    expect(markup).toContain("You&#x27;ve completed this scenario.");
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("<form");
    expect(markup).not.toContain("<fieldset");
    expect(markup).not.toContain("<dialog");
    expect(markup).not.toContain("submit once");
  });

  it("content unavailable offers no form, only Back to Today", async () => {
    mockState.scenario = async () => ({ state: "content_unavailable" });
    const markup = await renderPage();
    expect(markup).toContain("This scenario isn&#x27;t available right now");
    expect(markup).not.toContain("<form");
    expect([...markup.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual(["/today"]);
  });

  it("has no demo links, fake XP or demo copy", async () => {
    const markup = await renderPage();
    for (const text of ["/mission-complete", "150", "XP awarded", "Stay calm", "Next"]) expect(markup).not.toContain(text);
  });
});

describe("XP on a completed scenario (Phase 6)", () => {
  const AWARD = 20;
  const completedWith = (xpEarned: number | null, totalXp: number | null) => {
    mockState.scenario = async () => ({ state: "completed", completion: { xpEarned, totalXp } });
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
    expect(markup).toContain("You&#x27;ve completed this scenario.");
  });

  it("query parameters cannot influence the values", async () => {
    completedWith(AWARD, 140);
    const props = { params: Promise.resolve({ missionId: MISSION }), searchParams: Promise.resolve({ xp: "9999", xpEarned: "9999", totalXp: "9999" }) };
    expect(renderToStaticMarkup(await ScenarioPage(props))).not.toContain("9999");
  });
});

describe("loading, error and not-found", () => {
  it("loading announces itself politely", () => {
    const markup = renderToStaticMarkup(createElement(ScenarioLoading));
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("Loading your scenario");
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
    const error = Object.assign(new Error("secret database detail"), { digest: "digest-555" });
    const markup = renderToStaticMarkup(createElement(ScenarioError, { error, retry: () => undefined }));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('href="/today"');
    expect(markup).not.toContain("secret database detail");
    expect(markup).not.toContain("digest-555");
  });

  it("Try again calls retry", () => {
    const retry = jest.fn();
    const button = findButton(ScenarioError({ error: new Error("x"), retry }));
    expect(button?.props.children).toBe("Try again");
    button?.props.onClick();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("not-found says nothing about ownership and links back to Today", () => {
    const markup = renderToStaticMarkup(createElement(ScenarioNotFound));
    expect(markup).toContain("We couldn&#x27;t find this scenario");
    expect(markup).toContain('href="/today"');
    for (const word of ["another employee", "belongs", "owner", "permission", "company"]) expect(markup.toLowerCase()).not.toContain(word);
  });
});

describe("the retired /scenario demo", () => {
  it("redirects to /today", () => {
    let signal: unknown = null;
    try {
      ScenarioIndexPage();
    } catch (error) {
      signal = error;
    }
    expect((signal as NavigationSignal).target).toBe("/today");
  });

  it("no longer contains the demo, whose form and service are deleted; the unused card stays", () => {
    const source = readFileSync(path.join(__dirname, "..", "page.tsx"), "utf8");
    for (const banned of ["ScenarioForm", "forms/scenario-form", "use client", "/mission-complete", "AppShell", "150"]) expect(source).not.toContain(banned);
    expect(existsSync(path.join(ROOT, "components/forms/scenario-form.tsx"))).toBe(false);
    expect(existsSync(path.join(ROOT, "services/scenario.service.ts"))).toBe(false);
    expect(existsSync(path.join(ROOT, "components/learning/scenario-card.tsx"))).toBe(true);
  });
});
