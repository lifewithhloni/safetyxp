import { describe, expect, it, jest } from "@jest/globals";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildBulkAssignmentBody,
  bulkAssignmentUrl,
  fetchAssignmentOptions,
  interpretBulkAssignmentResponse,
  parseAssignmentOptions,
  submitBulkAssignment,
  type AssignmentOptions,
} from "./campaign-bulk-assignment-request";
import { CampaignBulkAssignment, CampaignBulkAssignmentView, type CampaignBulkAssignmentViewProps } from "./campaign-bulk-assignment";

/** Phase 10 Stage R10.3-2D.5: the "Assign a group" requests and card (28-32). */

const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";
const OPTIONS: AssignmentOptions = {
  campaignStatus: "published",
  assignable: true,
  activeEmployeeCount: 12,
  unassignedActiveEmployeeCount: 9,
  departments: [
    { id: "d-ops", name: "Operations", activeEmployeeCount: 7, unassignedActiveEmployeeCount: 5 },
    { id: "d-empty", name: "Warehouse", activeEmployeeCount: 0, unassignedActiveEmployeeCount: 0 },
  ],
};
const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

describe("requests", () => {
  it("speaks only the bulk route's contract", () => {
    expect(bulkAssignmentUrl(CAMPAIGN)).toBe(`/api/admin/campaigns/${CAMPAIGN}/assignments/bulk`);
    expect(buildBulkAssignmentBody("all_active", ["ignored"])).toEqual({ mode: "all_active" });
    expect(buildBulkAssignmentBody("departments", ["d-ops"])).toEqual({ mode: "departments", departmentIds: ["d-ops"] });
  });

  it("accepts only well-formed options", async () => {
    expect(parseAssignmentOptions(OPTIONS)).toEqual(OPTIONS);
    expect(parseAssignmentOptions({ ...OPTIONS, activeEmployeeCount: -1 })).toBeNull();
    expect(parseAssignmentOptions({ ...OPTIONS, departments: [{ id: "x" }] })).toBeNull();
    await expect(fetchAssignmentOptions(CAMPAIGN, jest.fn(respond(200, OPTIONS)) as unknown as typeof fetch)).resolves.toEqual(OPTIONS);
    await expect(fetchAssignmentOptions(CAMPAIGN, jest.fn(respond(404, { error: "Campaign not found." })) as unknown as typeof fetch)).rejects.toThrow("Campaign not found.");
  });

  it("interprets counts, empty selections and refusals", () => {
    expect(interpretBulkAssignmentResponse(200, { matchedEmployeeCount: 5, newlyAssignedCount: 3, alreadyAssignedCount: 2 }))
      .toEqual({ tone: "success", message: "3 employees assigned. 2 employees already assigned.", refresh: true });
    expect(interpretBulkAssignmentResponse(200, { matchedEmployeeCount: 1, newlyAssignedCount: 1, alreadyAssignedCount: 0 }).message).toBe("1 employee assigned.");
    expect(interpretBulkAssignmentResponse(200, { matchedEmployeeCount: 0, newlyAssignedCount: 0, alreadyAssignedCount: 0 }))
      .toEqual({ tone: "warning", message: "No active employees match this selection, so nobody was assigned.", refresh: false });
    expect(interpretBulkAssignmentResponse(200, { matchedEmployeeCount: "5" }).refresh).toBe(true);
    expect(interpretBulkAssignmentResponse(400, { error: "One or more selected departments are unavailable." }).message).toBe("One or more selected departments are unavailable.");
    const failed = interpretBulkAssignmentResponse(500, { error: "500 employee(s) were assigned before the assignment stopped. Run the assignment again to finish; nobody is assigned twice." });
    expect(failed.tone).toBe("error");
    expect(failed.refresh).toBe(true);
    expect(interpretBulkAssignmentResponse(429, {}).message).toContain("Too many");
    expect(interpretBulkAssignmentResponse(400, { error: "<script>" }).message).toBe("The assignment was not accepted.");
  });

  it("31. sends one request at a time; departments mode needs a selection", async () => {
    let release: (value: Response) => void = () => {};
    const fetcher = jest.fn(() => new Promise<Response>((resolve) => { release = resolve; })) as unknown as typeof fetch;
    const pendingRef = { current: false };
    const first = submitBulkAssignment({ campaignId: CAMPAIGN, mode: "all_active", departmentIds: [], fetcher, pendingRef });
    expect(await submitBulkAssignment({ campaignId: CAMPAIGN, mode: "all_active", departmentIds: [], fetcher, pendingRef })).toBeNull();
    release(new Response(JSON.stringify({ matchedEmployeeCount: 1, newlyAssignedCount: 1, alreadyAssignedCount: 0 }), { status: 200 }));
    expect((await first)?.tone).toBe("success");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [, init] = (fetcher as unknown as jest.Mock).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ mode: "all_active" });
    const none = await submitBulkAssignment({ campaignId: CAMPAIGN, mode: "departments", departmentIds: [], fetcher, pendingRef });
    expect(none).toEqual({ tone: "error", message: "Select one or more departments.", refresh: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("a network failure is a retryable warning that refreshes", async () => {
    const result = await submitBulkAssignment({ campaignId: CAMPAIGN, mode: "all_active", departmentIds: [], fetcher: (() => Promise.reject(new Error("x"))) as unknown as typeof fetch, pendingRef: { current: false } });
    expect(result?.tone).toBe("warning");
    expect(result?.refresh).toBe(true);
  });
});

describe("CampaignBulkAssignmentView", () => {
  const noop = () => {};
  const view = (patch: Partial<CampaignBulkAssignmentViewProps> = {}) => renderToStaticMarkup(
    <CampaignBulkAssignmentView options={OPTIONS} loadError="" mode="all_active" selectedDepartmentIds={[]} confirming={false} saving={false} outcome={null}
      onModeChange={noop} onDepartmentToggle={noop} onStart={noop} onConfirm={noop} onCancel={noop} onRetry={noop} {...patch} />,
  );

  it("28-30. offers both group methods with correct counts and says deactivated employees are excluded", () => {
    const markup = view();
    expect(markup).toContain("All active employees");
    expect(markup).toContain("12 active employees, 9 not yet assigned");
    expect(markup).toContain("Selected departments");
    expect(markup).toContain("2 departments available");
    expect(markup).toContain("Deactivated employees are always excluded");
    expect(markup).toContain("To pick individual employees, use the list below.");
    expect(markup).toContain("Assign all active employees…");
  });

  it("lists departments with counts, including an empty one", () => {
    const markup = view({ mode: "departments", selectedDepartmentIds: ["d-ops"] });
    expect(markup).toContain("Operations");
    expect(markup).toContain("7 active employees, 5 not yet assigned");
    expect(markup).toContain("Warehouse");
    expect(markup).toContain("No active employees");
    expect(markup).toContain("Assign selected departments…");
  });

  it("the start button is disabled without a selection, and while confirming or saving", () => {
    expect(view({ mode: "departments" })).toMatch(/<button[^>]*disabled=""[^>]*>Assign selected departments…/);
    const confirming = view({ mode: "departments", selectedDepartmentIds: ["d-ops"], confirming: true });
    expect(confirming).toContain("Assign this campaign to the active employees of 1 department (5 not yet assigned)?");
    expect(confirming).toContain("each newly assigned employee sees it immediately and receives their missions");
    const saving = view({ confirming: true, saving: true });
    expect(saving).toContain("Assigning…");
    expect(saving).toContain("Assigning employees…");
  });

  it("explains a draft campaign's visibility in the confirmation", () => {
    expect(view({ options: { ...OPTIONS, campaignStatus: "draft" }, confirming: true })).toContain("employees will see it only once it is published");
  });

  it("32. empty, unassignable, loading and error states", () => {
    expect(view({ options: { ...OPTIONS, activeEmployeeCount: 0, unassignedActiveEmployeeCount: 0, departments: [] } })).toContain("Your company has no active employees to assign.");
    expect(view({ options: { ...OPTIONS, departments: [] } })).toContain("Your company has no departments yet.");
    expect(view({ options: { ...OPTIONS, assignable: false } })).toContain("This campaign no longer accepts new employees.");
    expect(view({ options: null })).toContain("Loading employee counts…");
    const failed = view({ options: null, loadError: "Campaign not found." });
    expect(failed).toContain("Campaign not found.");
    expect(failed).toContain(">Retry<");
    expect(view({ outcome: { tone: "error", message: "Refused.", refresh: false } })).toContain('role="alert"');
  });

  it("the stateful card renders its loading state", () => {
    expect(renderToStaticMarkup(<CampaignBulkAssignment campaignId={CAMPAIGN} onAssigned={() => {}} />)).toContain("Loading employee counts…");
  });
});
