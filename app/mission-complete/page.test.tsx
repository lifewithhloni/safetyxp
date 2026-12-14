import { describe, expect, it, jest } from "@jest/globals";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Employee Integration Phase 6 (owner decision D5): the retired completion demo. */

jest.mock("next/navigation", () => ({
  redirect: jest.fn((target: string) => {
    throw new Error(`redirect:${target}`);
  }),
}));

import MissionCompletePage from "./page";

describe("/mission-complete", () => {
  it("redirects to /today", () => {
    expect(() => MissionCompletePage()).toThrow("redirect:/today");
  });

  it("no longer contains the demo's claims, and has no mission-specific route", () => {
    const source = readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    for (const text of ["Compliance updated", "Your response is recorded", "AppShell", "searchParams"]) expect(source).not.toContain(text);
    expect(readdirSync(__dirname).sort()).toEqual(["page.test.tsx", "page.tsx"]);
  });
});
