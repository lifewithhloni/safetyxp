import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

// Recovery stage R4c: the admin list's Retry action against the R4b route's actual response contract
// (app/api/policies/[policyId]/documents/[documentId]/retry/route.ts). fetch is faked; no network.

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));

import {
  PolicyDocumentRetryView,
  policyDocumentRetryUrl,
  RETRY_MESSAGES,
  retryPolicyDocument,
  runRetry,
  type RetryResultTone,
  type RetryViewState,
} from "./policy-document-retry";
import { DOCUMENT_EXTRACTION_FAILURE_MESSAGES } from "@/lib/uploads/document-extraction-failure";

const POLICY = "11111111-1111-4111-8111-111111111111";
const DOC = "22222222-2222-4222-8222-222222222222";
const OTHER_DOC = "33333333-3333-4333-8333-333333333333";

type Call = { url: string; init: RequestInit | undefined };
function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ready = (overrides: Record<string, unknown> = {}) =>
  json(200, { success: true, documentId: DOC, extractionStatus: "ready", structureStatus: "ready", jobId: "job-1", jobStatus: "held", ...overrides });

const retry = (fetcher: typeof fetch, pendingRef = { current: false }) => retryPolicyDocument({ fetcher, policyId: POLICY, documentId: DOC, pendingRef });

describe("retry request", () => {
  it("POSTs to the R4b route for this policy and document, with no body or authority-bearing values", async () => {
    const { fetcher, calls } = fakeFetch(() => ready());
    await retry(fetcher);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`/api/policies/${POLICY}/documents/${DOC}/retry`);
    expect(calls[0].init).toEqual({ method: "POST" });
    expect(JSON.stringify(calls[0].init)).not.toMatch(/company|storage|file_?type|file_?size|path/i);
  });

  it("encodes the path segments", () => {
    expect(policyDocumentRetryUrl("a/b", "c?d")).toBe("/api/policies/a%2Fb/documents/c%3Fd/retry");
  });

  it("sends nothing while this row's request is pending (duplicate click)", async () => {
    let release!: (r: Response) => void;
    const { fetcher, calls } = fakeFetch(() => new Promise<Response>((resolve) => { release = resolve; }));
    const pendingRef = { current: false };
    const first = retry(fetcher, pendingRef);
    expect(pendingRef.current).toBe(true);
    await expect(retry(fetcher, pendingRef)).resolves.toEqual({ kind: "busy" });
    expect(calls).toHaveLength(1);
    release(ready());
    await first;
    expect(pendingRef.current).toBe(false);
  });

  it("does not block another row: each row has its own guard", async () => {
    let release!: (r: Response) => void;
    const { fetcher, calls } = fakeFetch((call) => (call.url.includes(DOC) ? new Promise<Response>((resolve) => { release = resolve; }) : json(200, { success: true, documentId: OTHER_DOC, extractionStatus: "failed" })));
    const rowA = { current: false };
    const rowB = { current: false };
    const pendingA = retryPolicyDocument({ fetcher, policyId: POLICY, documentId: DOC, pendingRef: rowA });
    await expect(retryPolicyDocument({ fetcher, policyId: POLICY, documentId: OTHER_DOC, pendingRef: rowB })).resolves.toMatchObject({ kind: "result" });
    expect(calls.map((c) => c.url)).toEqual([policyDocumentRetryUrl(POLICY, DOC), policyDocumentRetryUrl(POLICY, OTHER_DOC)]);
    expect(rowA.current).toBe(true);
    release(ready());
    await pendingA;
  });
});

describe("retry response contract", () => {
  it.each([
    ["ready, structure persisted, held job", ready(), { tone: "success", message: RETRY_MESSAGES.complete }],
    ["ready, structure stored as failed, held job", ready({ structureStatus: "failed" }), { tone: "warning", message: RETRY_MESSAGES.structureFailed }],
    ["ready, structure not persisted, no job", ready({ structureStatus: "not_persisted", jobId: null, jobStatus: "not_created" }), { tone: "warning", message: RETRY_MESSAGES.notPrepared }],
    ["ready, structure persisted, job not created", ready({ jobId: null, jobStatus: "not_created" }), { tone: "warning", message: RETRY_MESSAGES.notPrepared }],
    ["extraction failed with a known code", json(200, { success: true, documentId: DOC, extractionStatus: "failed", failureCode: "no_text" }), { tone: "error", message: `Text extraction failed again. ${DOCUMENT_EXTRACTION_FAILURE_MESSAGES.no_text}`, refresh: true }],
    ["extraction failed with an unknown code", json(200, { success: true, documentId: DOC, extractionStatus: "failed", failureCode: "<b>x</b>" }), { tone: "error", message: RETRY_MESSAGES.extractionFailed, refresh: true }],
    ["extraction failed", json(200, { success: true, documentId: DOC, extractionStatus: "failed" }), { tone: "error", message: RETRY_MESSAGES.extractionFailed }],
  ])("%s", async (_label, response, expected) => {
    const { fetcher } = fakeFetch(() => response);
    await expect(retry(fetcher)).resolves.toEqual({ kind: "result", refresh: true, ...expected });
  });

  it("never presents not_persisted, a missing job or a failed extraction as full success", async () => {
    for (const response of [
      ready({ structureStatus: "not_persisted", jobId: null, jobStatus: "not_created" }),
      ready({ jobId: null, jobStatus: "not_created" }),
      json(200, { success: true, documentId: DOC, extractionStatus: "failed" }),
    ]) {
      const { fetcher } = fakeFetch(() => response);
      const outcome = await retry(fetcher);
      expect(outcome).toMatchObject({ kind: "result" });
      expect((outcome as { tone: string }).tone).not.toBe("success");
      expect((outcome as { message: string }).message).not.toBe(RETRY_MESSAGES.complete);
    }
  });

  it("never claims that AI content was generated", () => {
    for (const message of Object.values(RETRY_MESSAGES)) expect(message).not.toMatch(/(?<!No AI content has )been generated|generated successfully|content (is )?ready/i);
    expect(RETRY_MESSAGES.complete).toContain("No AI content has been generated yet");
  });

  it.each([
    ["no body", new Response("not json", { status: 200 })],
    ["another document's id", ready({ documentId: OTHER_DOC })],
    ["success false", ready({ success: false })],
    ["an unknown extraction status", ready({ extractionStatus: "queued" })],
    ["an unknown structure status", ready({ structureStatus: "weird" })],
    ["a held job without an id", ready({ jobId: null })],
    ["an unknown job status", ready({ jobStatus: "running" })],
  ])("treats a 200 with %s as incomplete (and still refreshes)", async (_label, response) => {
    const { fetcher } = fakeFetch(() => response);
    await expect(retry(fetcher)).resolves.toEqual({ kind: "result", tone: "error", message: RETRY_MESSAGES.incomplete, refresh: true });
  });

  it.each([
    [409, RETRY_MESSAGES.notEligible, true],
    [403, RETRY_MESSAGES.forbidden, false],
    [404, RETRY_MESSAGES.notFound, false],
    [429, RETRY_MESSAGES.rateLimited, false],
    [500, RETRY_MESSAGES.failed, false],
    [502, RETRY_MESSAGES.failed, false],
  ])("maps HTTP %i to a fixed message (refresh: %s)", async (status, message, refresh) => {
    const { fetcher } = fakeFetch(() => json(status as number, { error: "internal: database detail at company-a/policy/x.pdf" }));
    const outcome = await retry(fetcher);
    expect(outcome).toEqual({ kind: "result", tone: "error", message, refresh });
    expect(JSON.stringify(outcome)).not.toMatch(/database detail|company-a/);
  });

  it("sends a signed-out admin to sign in and back to this policy", async () => {
    const { fetcher } = fakeFetch(() => json(401, { error: "Unauthorized." }));
    await expect(retry(fetcher)).resolves.toEqual({ kind: "login", location: `/login?redirect=${encodeURIComponent(`/admin/policies/${POLICY}`)}` });
  });

  it("reports a network failure safely and frees the row", async () => {
    const pendingRef = { current: false };
    const fetcher = (async () => { throw new TypeError("Failed to fetch: internal host detail"); }) as unknown as typeof fetch;
    const outcome = await retry(fetcher, pendingRef);
    expect(outcome).toEqual({ kind: "result", tone: "error", message: RETRY_MESSAGES.network, refresh: false });
    expect(JSON.stringify(outcome)).not.toContain("internal host detail");
    expect(pendingRef.current).toBe(false);
  });
});

describe("runRetry: pending state, refresh and navigation", () => {
  let states: RetryViewState[];
  let refresh: jest.Mock;
  let navigate: jest.Mock;
  beforeEach(() => {
    states = [];
    refresh = jest.fn();
    navigate = jest.fn();
  });
  const run = (fetcher: typeof fetch, pendingRef = { current: false }) =>
    runRetry({ fetcher, policyId: POLICY, documentId: DOC, pendingRef, setState: (s) => states.push(s), refresh, navigate });

  it("shows pending, then the result, then refreshes the server-rendered list once", async () => {
    const { fetcher } = fakeFetch(() => ready());
    await run(fetcher);
    expect(states).toEqual([{ status: "pending" }, { status: "done", tone: "success", message: RETRY_MESSAGES.complete }]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("refreshes after a failed extraction and after not-eligible, so the stored status is shown", async () => {
    await run(fakeFetch(() => json(200, { success: true, documentId: DOC, extractionStatus: "failed" })).fetcher);
    await run(fakeFetch(() => json(409, { error: "x" })).fetcher);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(states.filter((s) => s.status === "done").map((s) => (s as { message: string }).message)).toEqual([RETRY_MESSAGES.extractionFailed, RETRY_MESSAGES.notEligible]);
  });

  it("does not refresh after a network error or a generic server error", async () => {
    await run((async () => { throw new Error("offline"); }) as unknown as typeof fetch);
    await run(fakeFetch(() => json(500, {})).fetcher);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("ignores a second click while pending: one request, one pending state", async () => {
    let release!: (r: Response) => void;
    const { fetcher, calls } = fakeFetch(() => new Promise<Response>((resolve) => { release = resolve; }));
    const pendingRef = { current: false };
    const first = run(fetcher, pendingRef);
    await run(fetcher, pendingRef);
    expect(calls).toHaveLength(1);
    expect(states).toEqual([{ status: "pending" }]);
    release(ready());
    await first;
    expect(states).toHaveLength(2);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("navigates to sign-in on 401 without refreshing", async () => {
    await run(fakeFetch(() => json(401, {})).fetcher);
    expect(navigate).toHaveBeenCalledWith(`/login?redirect=${encodeURIComponent(`/admin/policies/${POLICY}`)}`);
    expect(refresh).not.toHaveBeenCalled();
    expect(states.at(-1)).toEqual({ status: "idle" });
  });

  it("starts no automatic retry or polling: exactly one request per click", async () => {
    const { fetcher, calls } = fakeFetch(() => json(200, { success: true, documentId: DOC, extractionStatus: "failed" }));
    jest.useFakeTimers();
    try {
      await run(fetcher);
      jest.advanceTimersByTime(60 * 60 * 1000);
      expect(calls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("PolicyDocumentRetryView", () => {
  const view = (state: RetryViewState, retryable = true) =>
    renderToStaticMarkup(createElement(PolicyDocumentRetryView, { state, retryable, fileName: "fire.pdf", onRetry: () => undefined }, createElement("span", null, "BADGE")));

  it("idle and retryable: an enabled, labelled Retry button next to the badge, no feedback", () => {
    const html = view({ status: "idle" });
    expect(html).toContain("BADGE");
    expect(html).toContain('aria-label="Retry text extraction for fire.pdf"');
    expect(html).toContain(">Retry</button>");
    expect(html).not.toContain('disabled=""');
    expect(html).not.toMatch(/role="(status|alert)"/);
  });

  it("idle and not retryable: only the badge", () => {
    const html = view({ status: "idle" }, false);
    expect(html).toContain("BADGE");
    expect(html).not.toContain("<button");
  });

  it("pending: the button is disabled with a concise loading state", () => {
    const html = view({ status: "pending" });
    expect(html).toMatch(/<button[^>]*disabled=""/);
    expect(html).toContain("Retrying…");
    expect(html).toContain(`role="status" aria-live="polite"`);
    expect(html).toContain(RETRY_MESSAGES.pending);
  });

  it.each<[RetryResultTone, string, string]>([
    ["success", "status", "text-emerald-800"],
    ["warning", "status", "text-amber-900"],
    ["error", "alert", "text-rose-800"],
  ])("shows %s feedback with role %s", (tone, role, className) => {
    const html = view({ status: "done", tone, message: "MESSAGE" });
    expect(html).toContain(`role="${role}"`);
    expect(html).toContain(className);
    expect(html).toContain("MESSAGE");
  });

  it("keeps the feedback after the refreshed row is no longer retryable (e.g. now ready)", () => {
    const html = view({ status: "done", tone: "success", message: RETRY_MESSAGES.complete }, false);
    expect(html).toContain(RETRY_MESSAGES.complete);
    expect(html).not.toContain("<button");
  });

  it("escapes the file name", () => {
    const html = renderToStaticMarkup(createElement(PolicyDocumentRetryView, { state: { status: "idle" }, retryable: true, fileName: '"><img src=x>', onRetry: () => undefined }, null));
    expect(html).not.toContain("<img");
  });
});
