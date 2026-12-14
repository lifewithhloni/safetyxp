import { describe, expect, it } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CompletionXp } from "./completion-xp";

/** Employee Integration Phase 6: the XP lines of a completed activity. */

const render = (xpEarned: number | null, totalXp: number | null) => renderToStaticMarkup(createElement(CompletionXp, { xpEarned, totalXp }));

describe("CompletionXp", () => {
  it.each([10, 20, 30])("states the recorded award %p and the total in factual wording", (award) => {
    const markup = render(award, 140);
    expect(markup).toContain(`>XP for this activity: ${award}</p>`);
    expect(markup).toContain(">Your total XP: 140</p>");
    expect(markup).not.toMatch(/just|you earned|new|level|streak|badge/i);
  });

  it("omits the activity line when it is null, with no fallback", () => {
    const markup = render(null, 140);
    expect(markup).not.toContain("XP for this activity");
    expect(markup).toContain("Your total XP: 140");
  });

  it("omits the total line when it is null: not zero, and not the award", () => {
    const markup = render(10, null);
    expect(markup).toContain("XP for this activity: 10");
    expect(markup).not.toContain("Your total XP");
  });

  it("renders nothing when both are null", () => {
    expect(render(null, null)).toBe("");
  });

  it("shows a stored zero total, and shows inconsistent values as given rather than reconciling them", () => {
    expect(render(null, 0)).toContain("Your total XP: 0");
    const markup = render(30, 5);
    expect(markup).toContain("XP for this activity: 30");
    expect(markup).toContain("Your total XP: 5");
  });
});
