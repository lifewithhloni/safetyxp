import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Phase 10 Stage R10.3-2D.5: GET/POST /api/admin/campaigns/[campaignId]/assignments/bulk. The real route,
 * same-origin check and rate limiter run; the two service functions (covered by
 * campaign-management.bulk-assignment.test.ts) and Sentry are replaced.
 */

jest.mock("server-only", () => ({}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/admin/campaign-management.service", () => {
  const actual = jest.requireActual("@/services/admin/campaign-management.service") as Record<string, unknown>;
  return { ...actual, assignCampaignAudience: jest.fn(), getCampaignAssignmentOptions: jest.fn() };
});

import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import { assignCampaignAudience, CampaignManagementError, getCampaignAssignmentOptions } from "@/services/admin/campaign-management.service";
import { GET, POST } from "./route";

const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";
const assignMock = assignCampaignAudience as jest.MockedFunction<typeof assignCampaignAudience>;
const optionsMock = getCampaignAssignmentOptions as jest.MockedFunction<typeof getCampaignAssignmentOptions>;
const context = { params: Promise.resolve({ campaignId: CAMPAIGN }) };

let ip = 0;
function post(body: unknown, options: { headers?: Record<string, string>; raw?: string; sameIp?: string } = {}) {
  return POST(new NextRequest(`https://app.example/api/admin/campaigns/${CAMPAIGN}/assignments/bulk`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "app.example", origin: "https://app.example", "x-forwarded-for": options.sameIp ?? `10.4.0.${(ip += 1)}`, ...options.headers },
    body: options.raw ?? JSON.stringify(body),
  }), context);
}

beforeEach(() => {
  assignMock.mockReset();
  optionsMock.mockReset();
});

describe("POST .../assignments/bulk", () => {
  it("passes the body to the service and returns its counts, no-store", async () => {
    const result = { mode: "all_active" as const, matchedEmployeeCount: 5, newlyAssignedCount: 5, alreadyAssignedCount: 0 };
    assignMock.mockResolvedValue(result);
    const response = await post({ mode: "all_active" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(result);
    expect(assignMock).toHaveBeenCalledWith(CAMPAIGN, { mode: "all_active" });
  });

  it("refuses cross-origin requests and invalid JSON before the service", async () => {
    expect((await post({ mode: "all_active" }, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await post(null, { raw: "{" })).status).toBe(400);
    expect(assignMock).not.toHaveBeenCalled();
  });

  it.each<[string, Error, number]>([
    ["unauthenticated", new EmployeeAccessError("unauthenticated"), 401],
    ["forbidden", new EmployeeAccessError("forbidden"), 403],
    ["invalid", new CampaignManagementError("invalid", "One or more selected departments are unavailable."), 400],
    ["not found", new CampaignManagementError("not_found", "Campaign not found."), 404],
    ["database", new CampaignManagementError("database", "Run the assignment again to finish; nobody is assigned twice."), 500],
  ])("maps %s to %d with the service's fixed message", async (_label, error, status) => {
    assignMock.mockRejectedValue(error);
    const response = await post({ mode: "all_active" });
    expect(response.status).toBe(status);
    expect((await response.json()).error).toBe(error.message);
  });

  it("an unexpected error is a generic 500", async () => {
    assignMock.mockRejectedValue(new Error('relation "profiles" secret'));
    const response = await post({ mode: "all_active" });
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });

  it("is rate limited per address (10 per minute)", async () => {
    assignMock.mockResolvedValue({ mode: "all_active", matchedEmployeeCount: 0, newlyAssignedCount: 0, alreadyAssignedCount: 0 });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await post({ mode: "all_active" }, { sameIp: "10.9.4.4" })).status);
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe("GET .../assignments/bulk", () => {
  it("returns the counts, no-store", async () => {
    const options = { campaignStatus: "draft", assignable: true, activeEmployeeCount: 3, unassignedActiveEmployeeCount: 3, departments: [] };
    optionsMock.mockResolvedValue(options);
    const response = await GET(new Request(`https://app.example/api/admin/campaigns/${CAMPAIGN}/assignments/bulk`), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(options);
  });

  it("maps a missing campaign to 404", async () => {
    optionsMock.mockRejectedValue(new CampaignManagementError("not_found", "Campaign not found."));
    expect((await GET(new Request("https://app.example/x"), context)).status).toBe(404);
  });
});
