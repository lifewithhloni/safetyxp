import { beforeEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Phase 10 Stage R10.3-2D.4: the campaign lifecycle service. The real service runs; only the Supabase
 * admin client's rpc (the migration 043 functions, covered by supabase/tests/campaign-lifecycle.test.mjs)
 * and Sentry are replaced. Table access through the admin client is a tripwire.
 */

jest.mock("server-only", () => ({}));
const mockRpc = jest.fn<(name: string, args: unknown) => Promise<unknown>>();
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { rpc: (name: string, args: unknown) => mockRpc(name, args), from: () => { throw new Error("no table access expected"); } },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { reportServerError } from "@/lib/security/sentry-server";
import {
  CAMPAIGN_LIFECYCLE_DATABASE_CODES,
  CAMPAIGN_LIFECYCLE_HTTP_STATUS,
  CAMPAIGN_PUBLICATION_ISSUES,
  CAMPAIGN_PUBLICATION_ISSUE_MESSAGES,
  CampaignLifecycleError,
  archiveCampaign,
  campaignLifecycleErrorResponseBody,
  getCampaignLifecycleState,
  publishCampaign,
} from "./campaign-lifecycle.service";

const COMPANY = "a1000000-0000-4000-8000-0000000000a1";
const ADMIN = "a1000000-0000-4000-8000-0000000000c1";
const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";
const actor = { actorId: ADMIN, companyId: COMPANY, role: "admin" };
const args = { p_actor_id: ADMIN, p_company_id: COMPANY, p_campaign_id: CAMPAIGN };

const published = (patch: Record<string, unknown> = {}) => ({ data: {
  campaignId: CAMPAIGN, status: "published", publishedAt: "2026-11-22T10:00:00+00:00", alreadyPublished: false,
  missionsCreated: 8, participantsWithMissions: 2, participantsSkipped: 1, ...patch }, error: null });

async function codeOf(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(CampaignLifecycleError);
  return (error as CampaignLifecycleError).code;
}

beforeEach(() => {
  mockRpc.mockReset();
  (reportServerError as jest.Mock).mockReset();
});

describe("publishCampaign", () => {
  it("calls publish_campaign once with the verified actor and campaign only", async () => {
    mockRpc.mockResolvedValue(published());
    const outcome = await publishCampaign({ actor, campaignId: CAMPAIGN.toUpperCase() });
    expect(mockRpc).toHaveBeenCalledTimes(1);
    expect(mockRpc).toHaveBeenCalledWith("publish_campaign", args);
    expect(outcome).toEqual({ campaignId: CAMPAIGN, status: "published", publishedAt: "2026-11-22T10:00:00+00:00", alreadyPublished: false, missionsCreated: 8, participantsWithMissions: 2, participantsSkipped: 1 });
  });

  it("passes through an idempotent replay", async () => {
    mockRpc.mockResolvedValue(published({ alreadyPublished: true, missionsCreated: 0 }));
    expect((await publishCampaign({ actor, campaignId: CAMPAIGN })).alreadyPublished).toBe(true);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["an employee", { role: "employee" }, "forbidden"],
    ["a malformed actor", { actorId: "x" }, "forbidden"],
  ])("refuses %s before any call", async (_label, patch, code) => {
    expect(await codeOf(publishCampaign({ actor: { ...actor, ...patch }, campaignId: CAMPAIGN }))).toBe(code);
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("a malformed campaign id is not found, without a call", async () => {
    expect(await codeOf(publishCampaign({ actor, campaignId: "nope" }))).toBe("campaign_not_found");
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it.each(CAMPAIGN_LIFECYCLE_DATABASE_CODES.map((code) => [code]))("maps the database code %s to the same fixed error", async (code) => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", message: code } });
    expect(await codeOf(publishCampaign({ actor, campaignId: CAMPAIGN }))).toBe(code);
  });

  it.each<[string, string]>([["40001", "lifecycle_retry"], ["40P01", "lifecycle_retry"], ["57014", "lifecycle_retry"], ["42501", "lifecycle_failed"], ["23505", "lifecycle_failed"]])(
    "maps SQLSTATE %s to %s, never exposing the database message", async (sqlState, expected) => {
      mockRpc.mockResolvedValue({ data: null, error: { code: sqlState, message: 'relation "daily_missions" secret' } });
      const error = await publishCampaign({ actor, campaignId: CAMPAIGN }).catch((e: unknown) => e) as CampaignLifecycleError;
      expect(error.code).toBe(expected);
      expect(error.message).not.toContain("daily_missions");
      expect(JSON.stringify((reportServerError as jest.Mock).mock.calls)).not.toContain("secret");
    });

  it.each<[string, () => Promise<unknown>]>([
    ["a transport failure", () => Promise.reject(new Error("offline"))],
    ["no database answer", () => Promise.resolve({ data: null, error: { message: "network" } })],
    ["an answer for another campaign", () => Promise.resolve(published({ campaignId: ADMIN }))],
    ["an answer without counts", () => Promise.resolve(published({ missionsCreated: undefined }))],
    ["an answer with another status", () => Promise.resolve(published({ status: "draft" }))],
  ])("treats %s as state_unknown (safe to retry)", async (_label, answer) => {
    mockRpc.mockImplementation(answer);
    expect(await codeOf(publishCampaign({ actor, campaignId: CAMPAIGN }))).toBe("state_unknown");
  });
});

describe("archiveCampaign", () => {
  it("calls archive_campaign and returns its outcome", async () => {
    mockRpc.mockResolvedValue({ data: { campaignId: CAMPAIGN, status: "archived", alreadyArchived: false }, error: null });
    expect(await archiveCampaign({ actor, campaignId: CAMPAIGN })).toEqual({ campaignId: CAMPAIGN, status: "archived", alreadyArchived: false });
    expect(mockRpc).toHaveBeenCalledWith("archive_campaign", args);
  });

  it("maps campaign_not_published and an unexpected status", async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "campaign_not_published" } });
    expect(await codeOf(archiveCampaign({ actor, campaignId: CAMPAIGN }))).toBe("campaign_not_published");
    mockRpc.mockResolvedValue({ data: { campaignId: CAMPAIGN, status: "published", alreadyArchived: false }, error: null });
    expect(await codeOf(archiveCampaign({ actor, campaignId: CAMPAIGN }))).toBe("state_unknown");
  });
});

describe("getCampaignLifecycleState", () => {
  it("returns the readiness read and accepts only known issue codes", async () => {
    mockRpc.mockResolvedValue({ data: { campaignId: CAMPAIGN, status: "draft", publishedAt: null, publishable: false, archivable: false, issues: ["lessons_missing", "deadline_invalid"] }, error: null });
    expect(await getCampaignLifecycleState({ actor, campaignId: CAMPAIGN })).toEqual({ campaignId: CAMPAIGN, status: "draft", publishedAt: null, publishable: false, archivable: false, issues: ["lessons_missing", "deadline_invalid"] });
    expect(mockRpc).toHaveBeenCalledWith("check_campaign_publication", args);

    mockRpc.mockResolvedValue({ data: { campaignId: CAMPAIGN, status: "draft", publishedAt: null, publishable: false, archivable: false, issues: ["<b>unknown</b>"] }, error: null });
    expect(await codeOf(getCampaignLifecycleState({ actor, campaignId: CAMPAIGN }))).toBe("state_unknown");
  });
});

describe("fixed messages and statuses", () => {
  it("every issue has a message and maps to 409; every code to its documented status", () => {
    for (const issue of CAMPAIGN_PUBLICATION_ISSUES) {
      expect(CAMPAIGN_PUBLICATION_ISSUE_MESSAGES[issue].length).toBeGreaterThan(10);
      expect(CAMPAIGN_LIFECYCLE_HTTP_STATUS[issue]).toBe(409);
    }
    expect(CAMPAIGN_LIFECYCLE_HTTP_STATUS.forbidden).toBe(403);
    expect(CAMPAIGN_LIFECYCLE_HTTP_STATUS.campaign_not_found).toBe(404);
    expect(CAMPAIGN_LIFECYCLE_HTTP_STATUS.state_unknown).toBe(503);
    const { status, body } = campaignLifecycleErrorResponseBody(new CampaignLifecycleError("state_unknown"));
    expect(status).toBe(503);
    expect(body).toEqual({ success: false, outcome: "state_unknown", error: expect.any(String), retryable: true });
    expect("retryable" in campaignLifecycleErrorResponseBody(new CampaignLifecycleError("campaign_archived")).body).toBe(false);
  });
});
