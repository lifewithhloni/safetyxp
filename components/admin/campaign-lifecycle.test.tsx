import { describe, expect, it, jest } from "@jest/globals";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));

import {
  LIFECYCLE_MESSAGES,
  interpretLifecycleResponse,
  lifecycleLoginLocation,
  lifecycleUrl,
  runLifecycleAction,
  type LifecycleViewState,
} from "./campaign-lifecycle";
import { CampaignLifecyclePanel, CampaignLifecycleView, type CampaignLifecycleViewProps } from "./campaign-lifecycle-panel";
import { CampaignDetail } from "./campaign-detail";

jest.mock("@/components/admin/campaign-assignment-manager", () => ({ CampaignAssignmentManager: () => <div>assignments</div> }));
jest.mock("@/components/admin/campaign-module-manager", () => ({ CampaignModuleManager: () => <div>modules</div> }));

/** Phase 10 Stage R10.3-2D.4: the publish/archive requests and the Publication panel. */

const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";
const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

describe("requests", () => {
  it("posts to the campaign's publish and archive routes", () => {
    expect(lifecycleUrl(CAMPAIGN, "publish")).toBe(`/api/admin/campaigns/${CAMPAIGN}/publish`);
    expect(lifecycleUrl(CAMPAIGN, "archive")).toBe(`/api/admin/campaigns/${CAMPAIGN}/archive`);
    expect(lifecycleLoginLocation(CAMPAIGN)).toBe(`/login?redirect=${encodeURIComponent(`/admin/learning-campaigns/${CAMPAIGN}`)}`);
  });

  it("interprets confirmed, replayed, incomplete and refused answers", () => {
    const pub = (patch: Record<string, unknown> = {}) => ({ success: true, result: { campaignId: CAMPAIGN, status: "published", alreadyPublished: false, ...patch } });
    expect(interpretLifecycleResponse("publish", 200, pub(), CAMPAIGN)).toEqual({ tone: "success", message: LIFECYCLE_MESSAGES.published, refresh: true, done: true });
    expect(interpretLifecycleResponse("publish", 200, pub({ alreadyPublished: true }), CAMPAIGN).message).toBe(LIFECYCLE_MESSAGES.alreadyPublished);
    expect(interpretLifecycleResponse("publish", 200, pub({ status: "draft" }), CAMPAIGN).message).toBe(LIFECYCLE_MESSAGES.incomplete);
    expect(interpretLifecycleResponse("archive", 200, { success: true, result: { campaignId: CAMPAIGN, status: "archived", alreadyArchived: false } }, CAMPAIGN).message).toBe(LIFECYCLE_MESSAGES.archived);
    const refused = interpretLifecycleResponse("publish", 409, { outcome: "lessons_missing", error: "The campaign requires lessons but has no learning module." }, CAMPAIGN);
    expect(refused.tone).toBe("error");
    expect(refused.message).toContain("requires lessons");
    expect(refused.refresh).toBe(true);
    expect(interpretLifecycleResponse("publish", 401, {}, CAMPAIGN).login).toBe(true);
    expect(interpretLifecycleResponse("publish", 503, {}, CAMPAIGN).tone).toBe("warning");
    expect(interpretLifecycleResponse("publish", 409, { error: "<img>" }, CAMPAIGN).message).toContain(LIFECYCLE_MESSAGES.refused);
  });

  it("runs one request at a time and refreshes only after the server answered", async () => {
    let release: (value: Response) => void = () => {};
    const fetcher = jest.fn(() => new Promise<Response>((resolve) => { release = resolve; })) as unknown as typeof fetch;
    const states: LifecycleViewState[] = [];
    const refresh = jest.fn();
    const pendingRef = { current: false };
    const run = () => runLifecycleAction({ action: "publish", campaignId: CAMPAIGN, fetcher, pendingRef, setState: (s) => states.push(s), refresh, navigate: jest.fn() });
    const first = run();
    await run();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    release(new Response(JSON.stringify({ success: true, result: { campaignId: CAMPAIGN, status: "published", alreadyPublished: false } }), { status: 200 }));
    await first;
    expect(states.map((s) => s.status)).toEqual(["pending", "done"]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("a network failure is a retryable warning without refresh; 401 navigates to sign-in", async () => {
    const states: LifecycleViewState[] = [];
    const refresh = jest.fn();
    const navigate = jest.fn();
    await runLifecycleAction({ action: "archive", campaignId: CAMPAIGN, fetcher: (() => Promise.reject(new Error("x"))) as unknown as typeof fetch, pendingRef: { current: false }, setState: (s) => states.push(s), refresh, navigate });
    expect(states.at(-1)).toEqual({ status: "done", tone: "warning", message: LIFECYCLE_MESSAGES.network, done: false });
    await runLifecycleAction({ action: "archive", campaignId: CAMPAIGN, fetcher: jest.fn(respond(401, {})) as unknown as typeof fetch, pendingRef: { current: false }, setState: (s) => states.push(s), refresh, navigate });
    expect(navigate).toHaveBeenCalledWith(lifecycleLoginLocation(CAMPAIGN));
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("CampaignLifecycleView", () => {
  const noop = () => {};
  const view = (patch: Partial<CampaignLifecycleViewProps> = {}) => renderToStaticMarkup(
    <CampaignLifecycleView status="draft" publishedAt={null} publishable={false} archivable={false} issues={[]} confirming={null} state={{ status: "idle" }}
      onStart={noop} onConfirm={noop} onCancel={noop} {...patch} />,
  );

  it("a draft with issues lists them and offers no publish action", () => {
    const markup = view({ issues: [{ code: "lessons_missing", message: "The campaign requires lessons but has no learning module." }] });
    expect(markup).toContain("not visible to employees");
    expect(markup).toContain("Before this campaign can be published");
    expect(markup).toContain("requires lessons");
    expect(markup).not.toContain("Publish…");
  });

  it("a publishable draft offers Publish, then asks for confirmation", () => {
    expect(view({ publishable: true })).toContain("Publish…");
    const confirm = view({ publishable: true, confirming: "publish" });
    expect(confirm).toContain("Publish this campaign?");
    expect(confirm).toContain("AI-generated content cannot be edited");
    expect(confirm).toContain(">Cancel<");
    expect(confirm).not.toContain("Publish…");
  });

  it("disables the confirmation while pending (no duplicate submission)", () => {
    const markup = view({ publishable: true, confirming: "publish", state: { status: "pending", action: "publish" } });
    expect(markup).toContain("Publishing…");
    expect((markup.match(/disabled=""/g) ?? []).length).toBe(2);
  });

  it("a published campaign shows its date and offers Archive with a warning that it cannot be republished", () => {
    const markup = view({ status: "published", publishedAt: "2026-11-22T10:00:00Z", archivable: true });
    expect(markup).toContain("Published on 22 Nov 2026");
    expect(markup).toContain("Archive…");
    expect(view({ status: "published", archivable: true, confirming: "archive" })).toContain("can never be published again");
  });

  it("an archived campaign offers no action", () => {
    const markup = view({ status: "archived", publishedAt: "2026-11-22T10:00:00Z" });
    expect(markup).toContain("cannot be published again");
    expect(markup).not.toContain("<button");
  });

  it("renders outcomes", () => {
    expect(view({ state: { status: "done", tone: "success", message: LIFECYCLE_MESSAGES.published, done: true } })).toContain(LIFECYCLE_MESSAGES.published);
    expect(view({ state: { status: "done", tone: "error", message: "Refused.", done: false } })).toContain('role="alert"');
  });

  it("the stateful panel renders its initial state", () => {
    const markup = renderToStaticMarkup(<CampaignLifecyclePanel campaignId={CAMPAIGN} status="draft" publishedAt={null} publishable archivable={false} issues={[]} />);
    expect(markup).toContain("Publish…");
  });
});

describe("CampaignDetail with the lifecycle", () => {
  const campaign = { id: CAMPAIGN, company_id: "c", name: "Campaign", description: null, official_deadline: "2026-12-31T00:00:00Z", learning_deadline: "2026-12-29T00:00:00Z",
    buffer_days: 2, status: "published" as const, created_by: null, published_at: "2026-11-22T10:00:00Z", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-22T10:00:00Z" };

  it("shows the publication date and the panel", () => {
    const markup = renderToStaticMarkup(<CampaignDetail campaign={campaign} modules={[]} lifecycle={{ kind: "found", status: "published", publishedAt: campaign.published_at, publishable: false, archivable: true, issues: [] }} />);
    expect(markup).toContain(">Published<");
    expect(markup).toContain("Archive…");
  });

  it("contains a failed readiness read; without the prop nothing changes", () => {
    expect(renderToStaticMarkup(<CampaignDetail campaign={campaign} modules={[]} lifecycle={{ kind: "error" }} />)).toContain("Publication status could not be loaded");
    expect(renderToStaticMarkup(<CampaignDetail campaign={{ ...campaign, published_at: null }} modules={[]} />)).not.toContain("Publication");
  });
});
