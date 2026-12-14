import { describe, expect, it, jest } from "@jest/globals";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
jest.mock("@/components/admin/campaign-assignment-manager", () => ({ CampaignAssignmentManager: () => <div>assignments</div> }));
jest.mock("@/components/admin/campaign-module-manager", () => ({ CampaignModuleManager: () => <div>modules</div> }));

import { CampaignDetail } from "./campaign-detail";
import type { CampaignAssessmentSettings, CampaignRecord } from "@/services/admin/campaign-management.service";

/**
 * Phase 10 Stage R10.3-2D.4.1: the read-only assessment requirements on the campaign page. There is no
 * campaign edit form or update API, so nothing is editable here in any status; the database
 * (migration 044) is the boundary that freezes these values once a campaign is published.
 */

const campaign = (status: CampaignRecord["status"]): CampaignRecord => ({
  id: "a1000000-0000-4000-8000-00000000c001", company_id: "c", name: "Campaign", description: null,
  official_deadline: "2026-12-31T00:00:00Z", learning_deadline: "2026-12-29T00:00:00Z", buffer_days: 2, status,
  created_by: null, published_at: status === "draft" ? null : "2026-11-22T10:00:00Z", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-22T10:00:00Z",
});
const settings: CampaignAssessmentSettings = {
  required_lesson_completion: true, required_quiz_completion: true, required_scenario_completion: false,
  requires_final_assessment: false, minimum_quiz_score: 80, minimum_final_assessment_score: 70,
};
const render = (status: CampaignRecord["status"], patch: Partial<CampaignAssessmentSettings> = {}) =>
  renderToStaticMarkup(<CampaignDetail campaign={campaign(status)} modules={[]} assessment={{ ...settings, ...patch }} />);

describe("assessment requirements on the campaign page", () => {
  it("a draft shows the settings and says they lock at publication", () => {
    const markup = render("draft");
    expect(markup).toContain("Assessment requirements");
    expect(markup).toContain("They are locked when the campaign is published.");
    expect(markup).toContain("Knowledge check pass mark");
    expect(markup).toContain("80%");
    expect(markup).toContain("Not required");
  });

  it.each(["published", "archived"] as const)("a %s campaign shows them as locked", (status) => {
    const markup = render(status);
    expect(markup).toContain("Locked. A published campaign keeps the assessment requirements and pass marks");
    expect(markup).toContain("Use a new campaign for different requirements.");
  });

  it("is read-only in every status: no input, select or button for these settings", () => {
    for (const status of ["draft", "published", "archived"] as const) {
      const section = render(status).split('aria-labelledby="assessment-settings"')[1].split("</section>")[0];
      expect(section).not.toMatch(/<input|<select|<button|<textarea/);
    }
  });

  it("shows the final assessment pass mark only when a final assessment is required", () => {
    expect(render("draft")).not.toContain("Final assessment pass mark");
    expect(render("draft", { requires_final_assessment: true })).toContain("Final assessment pass mark");
  });

  it("without settings (a failed read) the section is omitted and the page still renders", () => {
    const markup = renderToStaticMarkup(<CampaignDetail campaign={campaign("published")} modules={[]} />);
    expect(markup).not.toContain("Assessment requirements");
    expect(markup).toContain("Campaign details");
  });
});
