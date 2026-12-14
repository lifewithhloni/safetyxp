import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * Phase 10 Stage R10.3-2D.4: POST /api/admin/campaigns/[campaignId]/publish and /archive.
 *
 * The real routes, the real same-origin check, rate limiter and authentication guard run, with the
 * real error mapping of the lifecycle service. Only publishCampaign / archiveCampaign (covered by
 * campaign-lifecycle.service.test), the session profile, the Supabase admin client (a tripwire) and
 * Sentry are replaced.
 */

const mockState: { profile: Record<string, unknown> | null } = { profile: null };

jest.mock("server-only", () => ({}));
jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => { throw new Error("no direct database access expected"); }),
  getCurrentProfile: jest.fn(async () => mockState.profile),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: jest.fn(() => { throw new Error("no direct table access expected"); }),
    rpc: jest.fn(() => { throw new Error("no RPC from the route expected"); }),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/admin/campaign-lifecycle.service", () => {
  const actual = jest.requireActual("@/services/admin/campaign-lifecycle.service") as Record<string, unknown>;
  return { ...actual, publishCampaign: jest.fn(), archiveCampaign: jest.fn() };
});

import { supabaseAdmin } from "@/lib/supabase/admin";
import { CampaignLifecycleError, archiveCampaign, publishCampaign } from "@/services/admin/campaign-lifecycle.service";
import { POST as publishPOST } from "./route";
import { POST as archivePOST } from "../archive/route";

const COMPANY = "a1000000-0000-4000-8000-0000000000a1";
const ADMIN = "a1000000-0000-4000-8000-0000000000c1";
const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";

const publishMock = publishCampaign as jest.MockedFunction<typeof publishCampaign>;
const archiveMock = archiveCampaign as jest.MockedFunction<typeof archiveCampaign>;
const PUBLISHED = { campaignId: CAMPAIGN, status: "published" as const, publishedAt: "2026-11-22T10:00:00Z", alreadyPublished: false, missionsCreated: 4, participantsWithMissions: 1, participantsSkipped: 0 };

let ip = 0;
function post(action: "publish" | "archive", options: { campaignId?: string; body?: string; headers?: Record<string, string>; sameIp?: string } = {}) {
  const campaignId = options.campaignId ?? CAMPAIGN;
  const request = new NextRequest(`https://app.example/api/admin/campaigns/${campaignId}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "app.example", origin: "https://app.example", "x-forwarded-for": options.sameIp ?? `10.3.0.${(ip += 1)}`, ...options.headers },
    body: options.body ?? "{}",
  });
  const handler = action === "publish" ? publishPOST : archivePOST;
  return handler(request, { params: Promise.resolve({ campaignId }) });
}

beforeEach(() => {
  mockState.profile = { id: ADMIN, company_id: COMPANY, email: "a@a.test", first_name: "A", last_name: "Admin", role: "admin" };
  publishMock.mockReset();
  archiveMock.mockReset();
});

describe.each(["publish", "archive"] as const)("POST .../%s", (action) => {
  const mock = () => (action === "publish" ? publishMock : archiveMock);
  const ok = () => (action === "publish" ? PUBLISHED : { campaignId: CAMPAIGN, status: "archived" as const, alreadyArchived: false });

  it("calls the service with the verified actor only, 200 and no-store", async () => {
    (mock() as jest.Mock).mockResolvedValue(ok() as never);
    const response = await post(action);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: true, result: ok() });
    expect(mock()).toHaveBeenCalledWith({ actor: { actorId: ADMIN, companyId: COMPANY, role: "admin" }, campaignId: CAMPAIGN });
  });

  it("an empty body is accepted too", async () => {
    (mock() as jest.Mock).mockResolvedValue(ok() as never);
    expect((await post(action, { body: "" })).status).toBe(200);
  });

  it("refuses unauthenticated (401) and employees (403) before the service", async () => {
    mockState.profile = null;
    expect((await post(action)).status).toBe(401);
    mockState.profile = { id: ADMIN, company_id: COMPANY, role: "employee" };
    expect((await post(action)).status).toBe(403);
    expect(mock()).not.toHaveBeenCalled();
  });

  it("refuses a cross-origin request", async () => {
    expect((await post(action, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect(mock()).not.toHaveBeenCalled();
  });

  it("answers 404 for a malformed campaign id and 400 for any body content", async () => {
    expect((await post(action, { campaignId: "not-a-uuid" })).status).toBe(404);
    const withBody = await post(action, { body: JSON.stringify({ companyId: COMPANY }) });
    expect(withBody.status).toBe(400);
    expect((await withBody.json()).outcome).toBe("invalid_request");
    expect(mock()).not.toHaveBeenCalled();
  });

  it.each<[string, number]>([["forbidden", 403], ["campaign_not_found", 404], ["campaign_archived", 409], ["lessons_missing", 409], ["campaign_not_published", 409], ["lifecycle_failed", 500], ["state_unknown", 503]])(
    "maps %s to %d with the fixed body", async (code, status) => {
      (mock() as jest.Mock).mockRejectedValue(new CampaignLifecycleError(code as never) as never);
      const response = await post(action);
      expect(response.status).toBe(status);
      const body = await response.json();
      expect(body.outcome).toBe(code);
      expect(body.success).toBe(false);
    });

  it("an unexpected error is a generic 500 that leaks nothing, and the route never touches the database", async () => {
    (mock() as jest.Mock).mockRejectedValue(new Error('relation "campaigns" secret') as never);
    const response = await post(action);
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
    expect(supabaseAdmin.from).not.toHaveBeenCalled();
    expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  });

  it("is rate limited per address (20 per minute)", async () => {
    (mock() as jest.Mock).mockResolvedValue(ok() as never);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1) statuses.push((await post(action, { sameIp: `10.8.${action.length}.1` })).status);
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});
