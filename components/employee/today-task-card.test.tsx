import { describe, expect, it } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ACTIVITY_LABELS,
  TodayEmptyState,
  TodayTaskCard,
  formatCompletionPercentage,
} from "@/components/employee/today-task-card";
import { TodayStatus } from "@/components/employee/today-status";
import type { TodayTask } from "@/types/employee-training";

/** Employee Integration Phase 2: the Today task card, empty state and status components. */

const TASK: TodayTask = {
  missionId: "a0000000-0000-4000-8000-000000000002",
  type: "quiz",
  title: "Knowledge check",
  estimatedMinutes: null,
  href: "/quick-check/a0000000-0000-4000-8000-000000000002",
};

function card(task: TodayTask = TASK, completionPercentage = 40) {
  return renderToStaticMarkup(createElement(TodayTaskCard, { task, completionPercentage }));
}

describe("formatCompletionPercentage", () => {
  it.each([
    [0, "0%"],
    [12.5, "12.5%"],
    [33.33, "33.33%"],
    [66.67, "66.67%"],
    [99.99, "99.99%"],
    [100, "100%"],
  ])("shows %p as stored, with up to two decimals and no whole-number rounding", (value, text) => {
    expect(formatCompletionPercentage(value)).toBe(text);
  });
});

describe("TodayTaskCard", () => {
  it("labels each activity type", () => {
    expect(ACTIVITY_LABELS).toEqual({ lesson: "Lesson", quiz: "Knowledge check", scenario: "Scenario" });
  });

  it("links Continue to exactly the task's href and nowhere else", () => {
    const markup = card();
    expect([...markup.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual([TASK.href]);
    expect(markup).toContain('aria-label="Continue knowledge check: Knowledge check"');
  });

  it("exposes an accessible progress indicator with the stored value", () => {
    const markup = card(TASK, 33.33);
    expect(markup).toContain('role="progressbar"');
    expect(markup).toContain('aria-labelledby="today-progress-label"');
    expect(markup).toContain('aria-valuemin="0"');
    expect(markup).toContain('aria-valuemax="100"');
    expect(markup).toContain('aria-valuenow="33.33"');
    expect(markup).toContain('aria-valuetext="33.33% of assigned training complete"');
  });

  it("keeps the drawn bar within 0-100 without changing the reported value", () => {
    const markup = card(TASK, 120);
    expect(markup).toContain("width:100%");
    expect(markup).toContain('aria-valuenow="120"');
  });

  it("renders the title as text, not HTML", () => {
    const markup = card({ ...TASK, title: "<img src=x onerror=alert(1)>" });
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;img");
  });

  it("marks icons as decorative and shows no XP", () => {
    const markup = card();
    expect(markup.match(/<svg/g)?.length).toBe(markup.match(/<svg[^>]*aria-hidden="true"/g)?.length);
    expect(markup).not.toContain("XP");
  });
});

describe("TodayEmptyState", () => {
  it("has a clear message and no button, link or progress", () => {
    const markup = renderToStaticMarkup(createElement(TodayEmptyState));
    expect(markup).toContain("You&#x27;re all caught up");
    expect(markup).not.toContain("<a ");
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("progressbar");
  });
});

describe("TodayStatus", () => {
  it("shows the compliance figure and the certificate status", () => {
    const markup = renderToStaticMarkup(createElement(TodayStatus, { completionPercentage: 37.5, certificateIssued: true }));
    expect(markup).toContain("Compliance: 37.5%");
    expect(markup).toContain("Certificate issued");
    expect(markup).toContain('href="/certificates"');
    expect(markup).toContain('id="progress"');
  });

  it("hides the compliance figure when there is none, but keeps the certificate status", () => {
    const markup = renderToStaticMarkup(createElement(TodayStatus, { completionPercentage: null, certificateIssued: false }));
    expect(markup).not.toContain("Compliance");
    expect(markup).toContain("No certificate issued yet");
  });

  it("shows a stored zero rather than hiding it", () => {
    const markup = renderToStaticMarkup(createElement(TodayStatus, { completionPercentage: 0, certificateIssued: false }));
    expect(markup).toContain("Compliance: 0%");
  });
});
