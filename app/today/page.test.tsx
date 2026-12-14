import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Employee Integration Phase 2: the Today page, its loading and error states, and the sidebar anchors
 * that point at it.
 *
 * The session guard and getTodayTask() are replaced (both are covered by their own Phase 1 tests), and
 * AppShell (a client layout with navigation) is a plain wrapper. The task card and status components run
 * for real.
 */

type TodayTaskResult = import("@/types/employee-training").TodayTaskResult;

const mockState: { calls: string[]; guard: () => Promise<unknown>; today: () => Promise<TodayTaskResult> } = {
  calls: [],
  guard: async () => CTX,
  today: async () => ({ state: "empty", completionPercentage: null, certificateIssued: false }),
};

jest.mock("server-only", () => ({}));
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
  getTodayTask: jest.fn(async (ctx: unknown) => {
    mockState.calls.push(`today:${JSON.stringify(ctx)}`);
    return mockState.today();
  }),
}));

import { employeeExperienceNavigation } from "@/constants/navigation";
import { getTodayTask } from "@/services/employee/training-read.service";
import TodayPage from "./page";
import TodayLoading from "./loading";
import TodayError from "./error";

const CTX = Object.freeze({ profileId: "e1000000-0000-4000-8000-0000000000a1", companyId: "c1000000-0000-4000-8000-0000000000a1" });
const MISSION = "a0000000-0000-4000-8000-000000000001";
const ROOT = path.resolve(__dirname, "..", "..");

function okResult(type: "lesson" | "quiz" | "scenario", overrides: Partial<{ completionPercentage: number; estimatedMinutes: number | null; certificateIssued: boolean }> = {}): TodayTaskResult {
  const href = { lesson: "/lesson", quiz: "/quick-check", scenario: "/scenario" }[type];
  return {
    state: "ok",
    task: { missionId: MISSION, type, title: "Working at height", estimatedMinutes: overrides.estimatedMinutes ?? null, href: `${href}/${MISSION}` },
    completionPercentage: overrides.completionPercentage ?? 40,
    certificateIssued: overrides.certificateIssued ?? false,
  };
}

async function renderPage() {
  return renderToStaticMarkup(await TodayPage());
}

function hrefs(markup: string) {
  return [...markup.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
}

beforeEach(() => {
  mockState.calls = [];
  mockState.guard = async () => CTX;
  mockState.today = async () => ({ state: "empty", completionPercentage: null, certificateIssued: false });
  jest.clearAllMocks();
});

describe("Today page data flow", () => {
  it("verifies the session first, then reads the task with exactly the guard's context", async () => {
    mockState.today = async () => okResult("lesson");
    await renderPage();
    expect(mockState.calls).toEqual(["guard", `today:${JSON.stringify(CTX)}`]);
    expect(getTodayTask).toHaveBeenCalledTimes(1);
  });

  it("lets a guard redirect through without reading any data", async () => {
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
    mockState.guard = async () => { throw redirect; };
    await expect(renderPage()).rejects.toBe(redirect);
    expect(getTodayTask).not.toHaveBeenCalled();
  });

  it("lets a service failure reach the error boundary instead of rendering partial data", async () => {
    const failure = new Error("Training could not be loaded.");
    mockState.today = async () => { throw failure; };
    await expect(renderPage()).rejects.toBe(failure);
  });
});

describe("Today page with a task", () => {
  const cases: ["lesson" | "quiz" | "scenario", string, string][] = [
    ["lesson", "Lesson", `/lesson/${MISSION}`],
    ["quiz", "Knowledge check", `/quick-check/${MISSION}`],
    ["scenario", "Scenario", `/scenario/${MISSION}`],
  ];
  it.each(cases)("shows a %s task with its label and Continue goes to the service's href", async (type, label, href) => {
    mockState.today = async () => okResult(type);
    const markup = await renderPage();
    expect(markup).toContain(`>${label}<`);
    expect(markup).toContain("Working at height");
    expect(markup).toContain(`href="${href}"`);
    expect(markup).toContain(`aria-label="Continue ${label.toLowerCase()}: Working at height"`);
    expect(markup.match(/>Continue</g)).toHaveLength(1);
  });

  it("has one Today heading, one task card and one progress indicator", async () => {
    mockState.today = async () => okResult("lesson");
    const markup = await renderPage();
    expect(markup.match(/<h1[^>]*>Today<\/h1>/g)).toHaveLength(1);
    expect(markup.match(/role="progressbar"/g)).toHaveLength(1);
    expect(markup.match(/id="mission"/g)).toHaveLength(1);
  });

  it.each([
    [0, "0%"],
    [33.33, "33.33%"],
    [37.5, "37.5%"],
    [100, "100%"],
  ])("shows completion_percentage %p as %s in both the progress bar and the compliance figure", async (value, text) => {
    mockState.today = async () => okResult("quiz", { completionPercentage: value });
    const markup = await renderPage();
    expect(markup).toContain(`aria-valuenow="${value}"`);
    expect(markup).toContain(`aria-valuetext="${text} of assigned training complete"`);
    expect(markup).toContain(`Compliance: ${text}`);
    expect(markup).toContain(`width:${value}%`);
  });

  it("shows the estimated time only when the service has one", async () => {
    mockState.today = async () => okResult("lesson", { estimatedMinutes: 4 });
    expect(await renderPage()).toContain("About 4 min");
    mockState.today = async () => okResult("quiz", { estimatedMinutes: null });
    expect(await renderPage()).not.toContain("About ");
  });

  it.each([
    [true, "Certificate issued"],
    [false, "No certificate issued yet"],
  ])("shows the service's certificate status (%p)", async (issued, text) => {
    mockState.today = async () => okResult("scenario", { certificateIssued: issued });
    const markup = await renderPage();
    expect(markup).toContain(text);
    expect(markup).toContain('href="/certificates"');
  });
});

describe("Today page with nothing to do", () => {
  it("shows the empty state, the stored percentage and the certificate status, with no Continue or progress bar", async () => {
    mockState.today = async () => ({ state: "empty", completionPercentage: 66.67, certificateIssued: true });
    const markup = await renderPage();
    expect(markup).toContain("You&#x27;re all caught up");
    expect(markup).toContain("Compliance: 66.67%");
    expect(markup).toContain("Certificate issued");
    expect(markup).not.toContain(">Continue<");
    expect(markup).not.toContain('role="progressbar"');
    expect(hrefs(markup)).toEqual(["/certificates"]);
  });

  it("invents no compliance figure when there is no published campaign", async () => {
    mockState.today = async () => ({ state: "empty", completionPercentage: null, certificateIssued: false });
    const markup = await renderPage();
    expect(markup).not.toContain("Compliance");
    expect(markup).not.toMatch(/\d+%/);
    expect(markup).toContain("No certificate issued yet");
  });
});

describe("no demo content remains", () => {
  it.each(["ok", "empty"] as const)("the %s page has no demo sections, demo links, XP or fake activity", async (state) => {
    mockState.today = async () => (state === "ok" ? okResult("lesson") : { state: "empty", completionPercentage: 0, certificateIssued: false });
    const markup = await renderPage();
    for (const text of ["Recent activity", "Your badges", "Quick resources", "Today&#x27;s tasks", "Continue learning", "View all", "XP", "streak", "Start mission"]) {
      expect(markup).not.toContain(text);
    }
    for (const href of hrefs(markup)) expect(["/certificates", `/lesson/${MISSION}`]).toContain(href);
  });

  it("the page no longer imports the mock mission, lesson or certificate sources", () => {
    const source = readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    for (const banned of ["mission-card", "mission.service", "policy.service", "getLessonContent", "certificate.service", "useAuth", "progress.service"]) {
      expect(source).not.toContain(banned);
    }
  });

  it("MissionCard and its test are deleted", () => {
    expect(existsSync(path.join(ROOT, "components/cards/mission-card.tsx"))).toBe(false);
    expect(existsSync(path.join(ROOT, "components/cards/mission-card.test.tsx"))).toBe(false);
  });
});

describe("sidebar anchors into Today", () => {
  const anchors = employeeExperienceNavigation
    .map((item) => item.href)
    .filter((href) => href.startsWith("/today#"))
    .map((href) => href.slice("/today#".length));

  it("only Missions and My Progress point into Today; the obsolete Resources link is gone", () => {
    expect(anchors).toEqual(["mission", "progress"]);
    expect(employeeExperienceNavigation.map((item) => item.label)).not.toContain("Resources");
  });

  it.each(["ok", "empty"] as const)("every Today anchor exists on the %s page", async (state) => {
    mockState.today = async () => (state === "ok" ? okResult("quiz") : { state: "empty", completionPercentage: null, certificateIssued: false });
    const markup = await renderPage();
    for (const anchor of anchors) expect(markup).toContain(`id="${anchor}"`);
  });
});

describe("loading and error states", () => {
  it("loading announces itself politely and shows no data", () => {
    const markup = renderToStaticMarkup(createElement(TodayLoading));
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain("Loading your training");
    expect(markup).not.toMatch(/\d+%/);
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
    const element = node as ReactElement<{ children?: ReactNode; onClick?: () => void }>;
    if (element.type === "button") return element as ReactElement<{ onClick: () => void; children: ReactNode }>;
    return findButton(element.props.children);
  }

  it("the error state shows a fixed alert, never the error's message or digest", () => {
    const error = Object.assign(new Error("secret database detail"), { digest: "digest-123" });
    const markup = renderToStaticMarkup(createElement(TodayError, { error, retry: () => undefined }));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("We couldn&#x27;t load your training right now");
    expect(markup).not.toContain("secret database detail");
    expect(markup).not.toContain("digest-123");
  });

  it("Try again calls retry", () => {
    const retry = jest.fn();
    const tree = TodayError({ error: new Error("x"), retry });
    const button = findButton(tree);
    expect(button?.props.children).toBe("Try again");
    button?.props.onClick();
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
