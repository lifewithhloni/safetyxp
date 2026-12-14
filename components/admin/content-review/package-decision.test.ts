import { describe, expect, it, jest } from "@jest/globals";
import { parseApprovePackageBody, parseRejectPackageBody } from "@/services/ai/ai-package-review.service";
import type { PackageReviewBlockCode } from "@/services/ai/package-review-actions";
import {
  ACTION_BLOCK_LABELS,
  DECISION_MESSAGES,
  actionBlockLabel,
  buildApproveBody,
  buildRejectBody,
  decisionLoginLocation,
  decisionUrl,
  interpretDecisionResponse,
  runDecision,
  type DecisionKind,
  type DecisionTarget,
  type DecisionViewState,
  type PendingRequestId,
} from "./package-decision";

const JOB = "8d401d69-68cc-4f76-8840-5fbc84ba8494";
const DIGEST = "d".repeat(64);
const GROUNDING = "9".repeat(64);
const ID1 = "c1000000-0000-4000-8000-0000000a0001";
const ID2 = "c1000000-0000-4000-8000-0000000a0002";

const target = (required = false, digest: string | null = DIGEST): DecisionTarget => ({
  jobId: JOB,
  packageDigest: digest,
  acknowledgement: { required, groundingContentSha256: required ? GROUNDING : null, warningCount: required ? 2 : 0 },
});

function response(status: number, body: unknown): Response {
  return new Response(body === undefined ? "not json" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const success = (decision: "approved" | "rejected", replayed = false) => ({
  success: true, result: { jobId: JOB, requestId: ID1, decision, status: decision === "approved" ? "APPROVED" : "REJECTED", jobStatus: decision === "approved" ? "APPROVED" : "REJECTED", packageDigest: DIGEST, replayed },
});
const refusal = (outcome: string, error: string, extra: object = {}) => ({ success: false, outcome, error, ...extra });

describe("request bodies", () => {
  it("approve sends exactly requestId and the server's digest when no acknowledgement is required", () => {
    expect(buildApproveBody(target(), ID1)).toEqual({ requestId: ID1, packageDigest: DIGEST });
  });

  it("approve adds the server's acknowledgement values, unchanged, only when required", () => {
    expect(buildApproveBody(target(true), ID1)).toEqual({
      requestId: ID1, packageDigest: DIGEST, groundingAcknowledgement: { acknowledged: true, groundingContentSha256: GROUNDING, warningCount: 2 },
    });
  });

  it("reject sends exactly requestId, the digest and the reason as typed", () => {
    expect(buildRejectBody(target(), ID1, "  Wrong ladder angle in lesson 2.  ")).toEqual({ requestId: ID1, packageDigest: DIGEST, reason: "  Wrong ladder angle in lesson 2.  " });
  });

  it("every body is accepted by the routes' own strict parsers (the existing contract)", () => {
    expect(parseApprovePackageBody(JSON.parse(JSON.stringify(buildApproveBody(target(), ID1))))).toEqual({ requestId: ID1, packageDigest: DIGEST, groundingAcknowledgement: null });
    expect(parseApprovePackageBody(JSON.parse(JSON.stringify(buildApproveBody(target(true), ID1)))).groundingAcknowledgement)
      .toEqual({ acknowledged: true, groundingContentSha256: GROUNDING, warningCount: 2 });
    expect(parseRejectPackageBody(JSON.parse(JSON.stringify(buildRejectBody(target(), ID1, "A reason that is long enough."))))).toEqual({ requestId: ID1, packageDigest: DIGEST, reason: "A reason that is long enough." });
  });

  it("targets the existing routes, URL-encoding the id", () => {
    expect(decisionUrl(JOB, "approve")).toBe(`/api/ai/packages/${JOB}/approve`);
    expect(decisionUrl(JOB, "reject")).toBe(`/api/ai/packages/${JOB}/reject`);
    expect(decisionUrl("a/b", "approve")).toBe("/api/ai/packages/a%2Fb/approve");
    expect(decisionLoginLocation(JOB)).toBe(`/login?redirect=${encodeURIComponent(`/admin/content-studio/${JOB}`)}`);
  });
});

describe("interpretDecisionResponse", () => {
  it("a confirmed approval or rejection is success, closes the controls and refreshes", () => {
    expect(interpretDecisionResponse("approve", 200, success("approved"))).toEqual({ tone: "success", message: DECISION_MESSAGES.approved, refresh: true, keepRequestId: false, decided: true });
    expect(interpretDecisionResponse("reject", 200, success("rejected"))).toMatchObject({ tone: "success", message: DECISION_MESSAGES.rejected, decided: true, refresh: true });
    expect(interpretDecisionResponse("approve", 200, success("approved", true))).toMatchObject({ message: DECISION_MESSAGES.replayed, decided: true });
  });

  it("a 200 without the documented body is never success", () => {
    for (const body of [null, {}, { success: true }, { success: true, result: { decision: "published" } }, { success: false, result: { decision: "approved" } }]) {
      const result = interpretDecisionResponse("approve", 200, body);
      expect(result.tone).not.toBe("success");
      expect(result.decided).toBe(false);
      expect(result.refresh).toBe(true);
    }
  });

  it("a 200 carrying the other decision says so", () => {
    expect(interpretDecisionResponse("approve", 200, success("rejected"))).toMatchObject({ tone: "warning", message: DECISION_MESSAGES.differentDecision, decided: true });
  });

  it("stale or conflicting package states refresh the page, with the server's fixed message", () => {
    for (const code of ["package_changed", "content_changed", "package_not_reviewable", "package_invalid", "request_id_conflict", "grounding_acknowledgement_mismatch"]) {
      const result = interpretDecisionResponse("approve", 409, refusal(code, "The package has changed since it was opened."));
      expect(result).toMatchObject({ tone: "warning", refresh: true, decided: false, keepRequestId: false });
      expect(result.message).toBe("The package has changed since it was opened. The page has been refreshed.");
    }
  });

  it("other refusals are errors that refresh, never success", () => {
    const result = interpretDecisionResponse("approve", 409, refusal("grounding_blocked", "The grounding check blocks approval of this package."));
    expect(result).toEqual({ tone: "error", message: "The grounding check blocks approval of this package. The page has been refreshed.", refresh: true, keepRequestId: false, decided: false });
  });

  it("validation failures show the server's message and keep the form", () => {
    expect(interpretDecisionResponse("reject", 400, refusal("invalid_rejection_reason", "A rejection reason of 10 to 2,000 characters is required.")))
      .toEqual({ tone: "error", message: "A rejection reason of 10 to 2,000 characters is required.", refresh: false, keepRequestId: false, decided: false });
  });

  it("an unknown outcome (503) keeps the request id for a safe retry", () => {
    expect(interpretDecisionResponse("approve", 503, refusal("state_unknown", "The outcome of the decision could not be confirmed.", { requestId: ID1, retryWithSameRequestId: true })))
      .toMatchObject({ tone: "warning", keepRequestId: true, refresh: false, decided: false });
  });

  it("maps session, permission, missing, rate-limit and server failures to fixed messages", () => {
    expect(interpretDecisionResponse("approve", 401, { error: "Unauthorized." })).toMatchObject({ message: DECISION_MESSAGES.login, login: true, decided: false });
    expect(interpretDecisionResponse("approve", 403, { error: "Forbidden." })).toMatchObject({ message: DECISION_MESSAGES.forbidden });
    expect(interpretDecisionResponse("approve", 404, { error: "Not found." })).toMatchObject({ message: DECISION_MESSAGES.notFound, refresh: true });
    expect(interpretDecisionResponse("approve", 429, { error: "Too many requests." })).toMatchObject({ message: DECISION_MESSAGES.rateLimited });
    expect(interpretDecisionResponse("approve", 500, { error: "The decision could not be completed." })).toMatchObject({ tone: "error", message: "The decision could not be completed.", decided: false });
    expect(interpretDecisionResponse("approve", 502, null)).toMatchObject({ message: DECISION_MESSAGES.failed });
  });

  it("never shows a long or markup-bearing body text", () => {
    expect(interpretDecisionResponse("reject", 400, { error: "<script>alert(1)</script>" }).message).toBe(DECISION_MESSAGES.invalid);
    expect(interpretDecisionResponse("reject", 400, { error: "x".repeat(301) }).message).toBe(DECISION_MESSAGES.invalid);
    expect(interpretDecisionResponse("reject", 500, { error: 'ERROR 42P01: relation "audit_logs" <detail>' }).message).toBe(DECISION_MESSAGES.failed);
  });
});

describe("runDecision", () => {
  function harness(responses: Array<Response | Error>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const events: string[] = [];
    const fetcher = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      events.push("fetch");
      const next = responses.shift();
      if (!next || next instanceof Error) throw next ?? new Error("no response");
      return next;
    }) as unknown as typeof fetch;
    const ids = [ID1, ID2, "c1000000-0000-4000-8000-0000000a0003"];
    const states: DecisionViewState[] = [];
    const deps = {
      fetcher,
      createRequestId: jest.fn(() => ids.shift()!),
      requestIdRef: { current: null } as PendingRequestId,
      pendingRef: { current: false },
      setState: (state: DecisionViewState) => { states.push(state); events.push(`state:${state.status}`); },
      refresh: jest.fn(() => { events.push("refresh"); }),
      navigate: jest.fn((location: string) => { events.push(`navigate:${location}`); }),
    };
    const run = (kind: DecisionKind, t = target(), reason?: string) => runDecision({ kind, target: t, reason, ...deps });
    return { calls, events, states, deps, run };
  }

  it("approves: pending, one POST with the exact body, then the server's outcome, then a refresh", async () => {
    const h = harness([response(200, success("approved"))]);
    await h.run("approve", target(true));
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe(`/api/ai/packages/${JOB}/approve`);
    expect(h.calls[0].init).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store" });
    expect(JSON.parse(String(h.calls[0].init.body))).toEqual({ requestId: ID1, packageDigest: DIGEST, groundingAcknowledgement: { acknowledged: true, groundingContentSha256: GROUNDING, warningCount: 2 } });
    expect(h.events).toEqual(["state:pending", "fetch", "state:done", "refresh"]);
    expect(h.states.at(-1)).toEqual({ status: "done", kind: "approve", tone: "success", message: DECISION_MESSAGES.approved, decided: true, retryable: false });
    expect(h.deps.requestIdRef.current).toBeNull();
  });

  it("rejects with the reason as typed", async () => {
    const h = harness([response(200, success("rejected"))]);
    await h.run("reject", target(), "The quiz contradicts section 2.");
    expect(JSON.parse(String(h.calls[0].init.body))).toEqual({ requestId: ID1, packageDigest: DIGEST, reason: "The quiz contradicts section 2." });
    expect(h.states.at(-1)).toMatchObject({ tone: "success", message: DECISION_MESSAGES.rejected, decided: true });
    expect(h.deps.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows no success and changes nothing before the server answers (no optimistic state)", async () => {
    let release!: (value: Response) => void;
    const h = harness([]);
    (h.deps.fetcher as unknown as jest.Mock).mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const running = h.run("approve");
    await Promise.resolve();
    expect(h.states).toEqual([{ status: "pending", kind: "approve" }]);
    expect(h.deps.refresh).not.toHaveBeenCalled();
    release(response(500, refusal("transition_failed", "The decision could not be completed. Nothing was changed.")));
    await running;
    expect(h.states.at(-1)).toMatchObject({ status: "done", tone: "error", decided: false });
    expect(h.deps.refresh).not.toHaveBeenCalled();
  });

  it("ignores a second submission while one is in flight", async () => {
    let release!: (value: Response) => void;
    const h = harness([]);
    (h.deps.fetcher as unknown as jest.Mock).mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const first = h.run("approve");
    const second = h.run("approve");
    const third = h.run("reject", target(), "Another reason entirely.");
    await second;
    await third;
    expect(h.deps.fetcher).toHaveBeenCalledTimes(1);
    release(response(200, success("approved")));
    await first;
    expect(h.deps.fetcher).toHaveBeenCalledTimes(1);
    expect(h.deps.pendingRef.current).toBe(false);
  });

  it("sends nothing without a server digest", async () => {
    const h = harness([]);
    await h.run("approve", target(false, null));
    expect(h.deps.fetcher).not.toHaveBeenCalled();
    expect(h.states).toEqual([]);
  });

  it("a stale package refreshes the page and shows no success", async () => {
    const h = harness([response(409, refusal("package_changed", "The package has changed since it was opened. Refresh the package and review it again."))]);
    await h.run("approve");
    expect(h.states.at(-1)).toMatchObject({ tone: "warning", decided: false, retryable: false });
    expect(h.events).toEqual(["state:pending", "fetch", "state:done", "refresh"]);
  });

  it("an unknown outcome keeps the request id, and the retry reuses it", async () => {
    const h = harness([
      response(503, refusal("state_unknown", "The outcome of the decision could not be confirmed. Retry with the same request ID; it will not be applied twice.", { requestId: ID1, retryWithSameRequestId: true })),
      response(200, success("approved", true)),
    ]);
    await h.run("approve");
    expect(h.states.at(-1)).toMatchObject({ tone: "warning", retryable: true, decided: false });
    expect(h.deps.refresh).not.toHaveBeenCalled();
    expect(h.deps.requestIdRef.current).toEqual({ kind: "approve", id: ID1 });
    await h.run("approve");
    expect(JSON.parse(String(h.calls[1].init.body)).requestId).toBe(ID1);
    expect(h.deps.createRequestId).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)).toMatchObject({ message: DECISION_MESSAGES.replayed, decided: true });
  });

  it("a network failure keeps the id; a different action gets a new id", async () => {
    const h = harness([new Error("fetch failed"), response(200, success("rejected"))]);
    await h.run("approve");
    expect(h.states.at(-1)).toMatchObject({ message: DECISION_MESSAGES.network, retryable: true });
    await h.run("reject", target(), "Reason after a failed approval attempt.");
    expect(JSON.parse(String(h.calls[1].init.body)).requestId).toBe(ID2);
  });

  it("a definitive failure clears the id, so the next attempt is a new request", async () => {
    const h = harness([response(400, refusal("invalid_rejection_reason", "A rejection reason of 10 to 2,000 characters is required.")), response(200, success("rejected"))]);
    await h.run("reject", target(), "short");
    expect(h.states.at(-1)).toMatchObject({ tone: "error", message: "A rejection reason of 10 to 2,000 characters is required.", decided: false });
    expect(h.deps.requestIdRef.current).toBeNull();
    await h.run("reject", target(), "A long enough reason this time.");
    expect(JSON.parse(String(h.calls[1].init.body)).requestId).toBe(ID2);
  });

  it("an expired session navigates to sign-in without refreshing", async () => {
    const h = harness([response(401, { error: "Unauthorized." })]);
    await h.run("approve");
    expect(h.deps.navigate).toHaveBeenCalledWith(decisionLoginLocation(JOB));
    expect(h.deps.refresh).not.toHaveBeenCalled();
  });

  it("an unreadable response body is never success", async () => {
    const h = harness([response(200, undefined)]);
    await h.run("approve");
    expect(h.states.at(-1)).toMatchObject({ tone: "warning", message: DECISION_MESSAGES.incomplete, decided: false });
  });
});

describe("unavailable actions", () => {
  it("labels every advisory block code of the review actions", () => {
    const codes: PackageReviewBlockCode[] = ["package_not_reviewable", "package_invalid", "package_changed", "policy_unavailable", "policy_not_approvable",
      "source_pin_missing", "provenance_mismatch", "source_unavailable", "source_not_ready", "source_pin_mismatch", "grounding_blocked"];
    expect(Object.keys(ACTION_BLOCK_LABELS).sort()).toEqual([...codes].sort());
    expect(actionBlockLabel({ available: false, code: "grounding_blocked" })).toBe(ACTION_BLOCK_LABELS.grounding_blocked);
    expect(actionBlockLabel({ available: true, code: "available" })).toBeNull();
  });
});
