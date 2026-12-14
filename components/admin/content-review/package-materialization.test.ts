import { describe, expect, it, jest } from "@jest/globals";
import {
  MATERIALIZATION_MESSAGES,
  buildMaterializationBody,
  interpretMaterializationResponse,
  materializationLoginLocation,
  materializationUrl,
  runMaterialization,
  type MaterializationViewState,
} from "./package-materialization";

/** Phase 10 Stage R10.3-2D.3: the client-safe materialisation request (no browser, injected fetch). */

const JOB = "a1000000-0000-4000-8000-00000000a001";
const CAMPAIGN = "a1000000-0000-4000-8000-00000000c001";

const success = (created: boolean, patch: Record<string, unknown> = {}) => ({
  success: true, result: { jobId: JOB, campaignId: CAMPAIGN, created, counts: { lessons: 4, quizQuestions: 8, scenarios: 3, flashcards: 10 }, ...patch },
});

describe("request shape", () => {
  it("posts only the campaign id to the package's materialize route", () => {
    expect(materializationUrl(JOB)).toBe(`/api/ai/packages/${JOB}/materialize`);
    expect(buildMaterializationBody(CAMPAIGN)).toEqual({ campaignId: CAMPAIGN });
    expect(materializationLoginLocation(JOB)).toBe(`/login?redirect=${encodeURIComponent(`/admin/content-studio/${JOB}`)}`);
  });
});

describe("interpretMaterializationResponse", () => {
  it("201 created and 200 already-materialised are confirmed outcomes that refresh the page", () => {
    expect(interpretMaterializationResponse(201, success(true), CAMPAIGN)).toEqual({ tone: "success", message: MATERIALIZATION_MESSAGES.created, refresh: true, done: true });
    expect(interpretMaterializationResponse(200, success(false), CAMPAIGN)).toEqual({ tone: "success", message: MATERIALIZATION_MESSAGES.alreadyMaterialized, refresh: true, done: true });
  });

  it("the success messages never claim publication", () => {
    expect(MATERIALIZATION_MESSAGES.created).toContain("still a draft");
    expect(MATERIALIZATION_MESSAGES.created).toContain("not visible to employees");
    expect(`${MATERIALIZATION_MESSAGES.created} ${MATERIALIZATION_MESSAGES.alreadyMaterialized}`).not.toMatch(/\bpublished\b/i);
  });

  it("a success answer for another campaign or without created is incomplete", () => {
    expect(interpretMaterializationResponse(201, success(true, { campaignId: JOB }), CAMPAIGN).done).toBe(false);
    expect(interpretMaterializationResponse(201, success(true, { created: "yes" }), CAMPAIGN).message).toBe(MATERIALIZATION_MESSAGES.incomplete);
    expect(interpretMaterializationResponse(200, { success: false }, CAMPAIGN).tone).toBe("warning");
  });

  it.each<[number, unknown, Partial<{ tone: string; refresh: boolean; login: boolean }>]>([
    [400, { error: "The request is invalid." }, { tone: "error", refresh: false }],
    [401, {}, { tone: "error", login: true }],
    [403, {}, { tone: "error", refresh: false }],
    [404, {}, { tone: "error", refresh: true }],
    [409, { outcome: "campaign_has_ai_package", error: "The selected campaign already contains a different AI package." }, { tone: "error", refresh: true }],
    [429, {}, { tone: "error", refresh: false }],
    [503, { outcome: "state_unknown" }, { tone: "warning", refresh: false }],
    [500, {}, { tone: "error", refresh: false }],
  ])("status %d", (status, body, expected) => {
    const result = interpretMaterializationResponse(status, body, CAMPAIGN);
    expect(result.done).toBe(false);
    for (const [key, value] of Object.entries(expected)) expect(result[key as keyof typeof result]).toBe(value);
  });

  it("shows the server's fixed message but never markup or long text", () => {
    expect(interpretMaterializationResponse(409, { error: "<script>x</script>" }, CAMPAIGN).message).toContain(MATERIALIZATION_MESSAGES.refused);
    expect(interpretMaterializationResponse(400, { error: "x".repeat(301) }, CAMPAIGN).message).toBe(MATERIALIZATION_MESSAGES.invalid);
  });
});

describe("runMaterialization", () => {
  function harness(answer: () => Promise<Response>) {
    const states: MaterializationViewState[] = [];
    const fetcher = jest.fn(answer) as unknown as typeof fetch;
    const refresh = jest.fn();
    const navigate = jest.fn();
    const pendingRef = { current: false };
    return { states, fetcher, refresh, navigate, pendingRef, run: () => runMaterialization({ jobId: JOB, campaignId: CAMPAIGN, fetcher, pendingRef, setState: (s) => states.push(s), refresh, navigate }) };
  }
  const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("sends one POST with { campaignId }, goes pending then done, then refreshes", async () => {
    const h = harness(respond(201, success(true)));
    await h.run();
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = (h.fetcher as unknown as jest.Mock).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/ai/packages/${JOB}/materialize`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ campaignId: CAMPAIGN });
    expect(h.states.map((s) => s.status)).toEqual(["pending", "done"]);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.pendingRef.current).toBe(false);
  });

  it("ignores a second submission while one is in flight", async () => {
    let release: (value: Response) => void = () => {};
    const h = harness(() => new Promise<Response>((resolve) => { release = resolve; }));
    const first = h.run();
    await h.run();
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    release(new Response(JSON.stringify(success(true)), { status: 201 }));
    await first;
    expect(h.states.filter((s) => s.status === "pending")).toHaveLength(1);
  });

  it("does nothing without a campaign", async () => {
    const h = harness(respond(201, success(true)));
    await runMaterialization({ jobId: JOB, campaignId: "", fetcher: h.fetcher, pendingRef: h.pendingRef, setState: (s) => h.states.push(s), refresh: h.refresh, navigate: h.navigate });
    expect(h.fetcher).not.toHaveBeenCalled();
  });

  it("a network failure is a retryable warning without refresh", async () => {
    const h = harness(() => Promise.reject(new Error("offline")));
    await h.run();
    expect(h.states.at(-1)).toEqual({ status: "done", tone: "warning", message: MATERIALIZATION_MESSAGES.network, done: false });
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it("401 navigates to sign-in instead of refreshing", async () => {
    const h = harness(respond(401, {}));
    await h.run();
    expect(h.navigate).toHaveBeenCalledWith(materializationLoginLocation(JOB));
    expect(h.refresh).not.toHaveBeenCalled();
  });
});
