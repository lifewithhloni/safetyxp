import { describe, expect, it, jest } from "@jest/globals";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));

import { PackageMaterializationPanel, PackageMaterializationView, type PackageMaterializationViewProps } from "./package-materialization-panel";
import { MATERIALIZATION_MESSAGES } from "./package-materialization";

/** Phase 10 Stage R10.3-2D.3: the "Use in a campaign" panel, rendered state by state. */

const JOB = "a1000000-0000-4000-8000-00000000a001";
const DRAFT_1 = { id: "a1000000-0000-4000-8000-00000000c001", name: "Q1 PPE refresher", officialDeadline: "2026-12-31T00:00:00.000Z" };
const DRAFT_2 = { id: "a1000000-0000-4000-8000-00000000c002", name: "Site induction", officialDeadline: null };
const noop = () => {};

function view(patch: Partial<PackageMaterializationViewProps> = {}) {
  return renderToStaticMarkup(
    <PackageMaterializationView
      materializedInto={[]}
      campaigns={[DRAFT_1, DRAFT_2]}
      selectedCampaignId=""
      confirming={false}
      state={{ status: "idle" }}
      formError={null}
      onSelect={noop}
      onStart={noop}
      onConfirm={noop}
      onCancel={noop}
      {...patch}
    />,
  );
}

describe("PackageMaterializationView", () => {
  it("lists only the given draft campaigns and explains that nothing is published", () => {
    const markup = view();
    expect(markup).toContain("Use in a campaign");
    expect(markup).toContain("Q1 PPE refresher (deadline 31 Dec 2026)");
    expect(markup).toContain("Site induction");
    expect(markup).toContain("stays a draft and is not visible to employees");
    expect(markup).toContain("Add to draft campaign");
    expect(markup).not.toMatch(/Publish/);
  });

  it("asks for confirmation before sending, naming the campaign and the one-package rule", () => {
    const markup = view({ selectedCampaignId: DRAFT_1.id, confirming: true });
    expect(markup).toContain("Add this package to &quot;Q1 PPE refresher&quot;?");
    expect(markup).toContain("A campaign can contain only one AI package");
    expect(markup).toContain("The original approved package is not changed");
    expect(markup).toContain(">Add to campaign<");
    expect(markup).toContain(">Cancel<");
  });

  it("disables the controls while the request is pending (no duplicate submission)", () => {
    const markup = view({ selectedCampaignId: DRAFT_1.id, confirming: true, state: { status: "pending" } });
    expect(markup).toContain("Adding…");
    expect(markup).toContain(MATERIALIZATION_MESSAGES.pending);
    expect((markup.match(/disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("shows the already-materialised state", () => {
    const markup = view({ materializedInto: [{ id: "c9", name: "Spring campaign", status: "draft", materializedAt: "2026-11-21T10:00:00.000Z" }] });
    expect(markup).toContain("This package is already in a campaign");
    expect(markup).toContain("Spring campaign");
    expect(markup).toContain("Draft, added 21 Nov 2026");
  });

  it("explains when no draft campaign can receive the package", () => {
    const markup = view({ campaigns: [] });
    expect(markup).toContain("No draft campaign can receive this package");
    expect(markup).not.toContain("<select");
  });

  it.each<["success" | "warning" | "error", string]>([
    ["success", MATERIALIZATION_MESSAGES.created],
    ["warning", MATERIALIZATION_MESSAGES.retry],
    ["error", "The selected campaign is no longer a draft."],
  ])("renders the %s outcome", (tone, message) => {
    const markup = view({ state: { status: "done", tone, message, done: tone === "success" } });
    expect(markup).toContain(message);
    expect(markup).toContain(tone === "error" ? 'role="alert"' : 'role="status"');
  });

  it("shows a form error", () => {
    expect(view({ formError: MATERIALIZATION_MESSAGES.selectCampaign })).toContain(MATERIALIZATION_MESSAGES.selectCampaign);
  });
});

describe("PackageMaterializationPanel", () => {
  it("renders its initial state", () => {
    const markup = renderToStaticMarkup(<PackageMaterializationPanel jobId={JOB} materializedInto={[]} campaigns={[DRAFT_1]} />);
    expect(markup).toContain("Select a draft campaign…");
    expect(markup).toContain("Add to draft campaign");
  });
});
