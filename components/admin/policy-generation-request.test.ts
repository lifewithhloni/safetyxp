import { describe, expect, it, jest } from "@jest/globals";
import { DOCUMENT_GENERATION_STATES, type DocumentGenerationStateKind } from "@/services/ai/policy-generation-state.service";
import {
  type GenerationAction,
  GENERATE_URL,
  GENERATION_MESSAGES,
  buildGenerateBody,
  generationActionFor,
  generationLoginLocation,
  interpretGenerateResponse,
  runGenerationRequest,
  type GenerationViewState,
} from "./policy-generation-request";

const POLICY = "a1000000-0000-4000-8000-00000000f001";
const DOC = "a1000000-0000-4000-8000-0000000d0001";
const JOB = "a1000000-0000-4000-8000-0000000e0001";

const response = (status: number, body: unknown) =>
  new Response(body === undefined ? "<html>gateway</html>" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("generationActionFor (the approved state mapping)", () => {
  it.each<[DocumentGenerationStateKind, GenerationAction | null]>([
    ["NO_JOB", "generate"], ["FAILED", "generate_new"], ["CANCELLED", "generate_new"], ["REJECTED", "generate_new"], ["HELD", "request"],
    ["REQUESTED", null], ["IN_PROGRESS", null], ["READY_FOR_REVIEW", null], ["APPROVED_OR_PUBLISHED", null], ["INCONSISTENT", null],
  ])("%s → %s", (state, action) => {
    expect(generationActionFor(state, true)).toBe(action);
  });

  it("offers nothing for a document whose text is not extracted", () => {
    for (const state of DOCUMENT_GENERATION_STATES) expect(generationActionFor(state, false)).toBeNull();
  });

  it("never offers a new package beside an approved or published one", () => {
    expect(generationActionFor("APPROVED_OR_PUBLISHED", true)).toBeNull();
  });
});

describe("the request", () => {
  it("uses only POST /api/ai/generate with exactly { policyId, policyDocumentId }", () => {
    expect(GENERATE_URL).toBe("/api/ai/generate");
    expect(buildGenerateBody(POLICY, DOC)).toEqual({ policyId: POLICY, policyDocumentId: DOC });
    expect(generationLoginLocation(POLICY)).toBe(`/login?redirect=${encodeURIComponent(`/admin/policies/${POLICY}`)}`);
  });
});

describe("interpretGenerateResponse (the route's documented answers)", () => {
  it("202 QUEUED is success with the job id, and never says the provider started", () => {
    const result = interpretGenerateResponse(202, { success: true, jobId: JOB, status: "QUEUED" });
    expect(result).toEqual({ tone: "success", message: GENERATION_MESSAGES.queued, jobId: JOB, refresh: true });
    expect(result.message).toMatch(/queued/i);
    expect(result.message).not.toMatch(/started|generating now|running/i);
  });

  it("202 with an existing active or review-ready job says no new job was created", () => {
    expect(interpretGenerateResponse(202, { success: true, jobId: JOB, status: "GENERATING" })).toMatchObject({ tone: "warning", message: GENERATION_MESSAGES.alreadyActive, jobId: JOB });
    expect(interpretGenerateResponse(202, { success: true, jobId: JOB, status: "READY_FOR_REVIEW" })).toMatchObject({ message: GENERATION_MESSAGES.alreadyReady, jobId: JOB });
  });

  it("a malformed 202 is never success and carries no job id", () => {
    for (const body of [null, {}, { success: true }, { success: true, jobId: "x", status: "QUEUED" }, { success: true, jobId: JOB, status: "APPROVED" }, { success: false, jobId: JOB, status: "QUEUED" }]) {
      expect(interpretGenerateResponse(202, body)).toEqual({ tone: "warning", message: GENERATION_MESSAGES.incomplete, jobId: null, refresh: true });
    }
  });

  it.each<[number, unknown, string]>([
    [400, { error: "Invalid request payload." }, GENERATION_MESSAGES.invalid],
    [401, { error: "Unauthorized." }, GENERATION_MESSAGES.login],
    [403, { error: "Forbidden." }, GENERATION_MESSAGES.forbidden],
    [404, { error: "Not found." }, GENERATION_MESSAGES.notFound],
    [409, { error: "The policy document is not ready.", code: "SOURCE_NOT_READY" }, GENERATION_MESSAGES.notReady],
    [409, { error: "This policy document's existing AI generation job is not tied to the document's current extracted text, so it cannot be used.", code: "source_pin_mismatch" },
      "This policy document's existing AI generation job is not tied to the document's current extracted text, so it cannot be used."],
    [409, { error: "<server text that is not shown>", code: "APPROVED_PACKAGE_EXISTS" }, GENERATION_MESSAGES.approvedExists],
    [409, { error: "Training content cannot be generated for this document because an approved or published package already exists for it.", code: "APPROVED_PACKAGE_EXISTS" }, GENERATION_MESSAGES.approvedExists],
    [422, { error: "The document is too long.", code: "SOURCE_TEXT_TOO_LARGE" }, "The document is too long."],
    [429, { error: "Too many requests." }, GENERATION_MESSAGES.rateLimited],
    [503, { error: "AI generation is temporarily unavailable.", code: "AI_GENERATION_DISABLED" }, GENERATION_MESSAGES.disabled],
    [500, { error: "Unable to start AI generation." }, GENERATION_MESSAGES.failed],
    [502, undefined, GENERATION_MESSAGES.failed],
  ])("HTTP %i → a fixed message, never success", (status, body, message) => {
    const result = interpretGenerateResponse(status, body);
    expect(result.message).toBe(message);
    expect(result.tone).toBe("error");
    expect(result.jobId).toBeNull();
  });

  it("never shows a long or markup-bearing server text", () => {
    expect(interpretGenerateResponse(409, { error: "<b>x</b>", code: "source_pin_missing" }).message).toBe(GENERATION_MESSAGES.pinConflict);
    expect(interpretGenerateResponse(422, { error: "y".repeat(401), code: "SOURCE_TEXT_TOO_LARGE" }).message).toBe(GENERATION_MESSAGES.tooLarge);
    expect(interpretGenerateResponse(409, { error: 'ERROR 23505 duplicate key "ai_generation_jobs_active"', code: "weird" }).message).toBe(GENERATION_MESSAGES.failed);
  });
});

describe("runGenerationRequest", () => {
  function harness(answers: Array<Response | Error>) {
    const events: string[] = [];
    const urls: string[] = [];
    const bodies: unknown[] = [];
    const fetcher = jest.fn(async (url: string, init: RequestInit) => {
      urls.push(url);
      bodies.push(JSON.parse(String(init.body)));
      events.push("fetch");
      const next = answers.shift();
      if (!next || next instanceof Error) throw next ?? new Error("no answer");
      return next;
    }) as unknown as typeof fetch;
    const states: GenerationViewState[] = [];
    const deps = {
      policyId: POLICY, documentId: DOC, fetcher, pendingRef: { current: false },
      setState: (state: GenerationViewState) => { states.push(state); events.push(`state:${state.status}`); },
      refresh: jest.fn(() => { events.push("refresh"); }),
      navigate: jest.fn((location: string) => { events.push(`navigate:${location}`); }),
    };
    return { events, urls, bodies, states, deps, run: () => runGenerationRequest(deps) };
  }

  it("sends one request, then shows the server-confirmed job and refreshes the page", async () => {
    const h = harness([response(202, { success: true, jobId: JOB, status: "QUEUED" })]);
    await h.run();
    expect(h.urls).toEqual(["/api/ai/generate"]);
    expect(h.bodies).toEqual([{ policyId: POLICY, policyDocumentId: DOC }]);
    expect(h.events).toEqual(["state:pending", "fetch", "state:done", "refresh"]);
    expect(h.states.at(-1)).toEqual({ status: "done", tone: "success", message: GENERATION_MESSAGES.queued, jobId: JOB });
  });

  it("shows nothing successful before the server answers", async () => {
    let release!: (value: Response) => void;
    const h = harness([]);
    (h.deps.fetcher as unknown as jest.Mock).mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const running = h.run();
    await Promise.resolve();
    expect(h.states).toEqual([{ status: "pending" }]);
    expect(h.deps.refresh).not.toHaveBeenCalled();
    release(response(503, { error: "AI generation is temporarily unavailable.", code: "AI_GENERATION_DISABLED" }));
    await running;
    expect(h.states.at(-1)).toMatchObject({ tone: "error", message: GENERATION_MESSAGES.disabled, jobId: null });
    expect(h.deps.refresh).not.toHaveBeenCalled();
  });

  it("ignores repeated submissions while one is in flight", async () => {
    let release!: (value: Response) => void;
    const h = harness([]);
    (h.deps.fetcher as unknown as jest.Mock).mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const first = h.run();
    await h.run();
    await h.run();
    expect(h.deps.fetcher).toHaveBeenCalledTimes(1);
    release(response(202, { success: true, jobId: JOB, status: "QUEUED" }));
    await first;
    expect(h.deps.pendingRef.current).toBe(false);
  });

  it("a lost answer is never success, is not resent, and refreshes so the real state is shown", async () => {
    const h = harness([new Error("fetch failed")]);
    await h.run();
    expect(h.deps.fetcher).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)).toEqual({ status: "done", tone: "warning", message: GENERATION_MESSAGES.network, jobId: null });
    expect(h.deps.refresh).toHaveBeenCalledTimes(1);
  });

  it("an unreadable answer is never success", async () => {
    const h = harness([response(202, undefined)]);
    await h.run();
    expect(h.states.at(-1)).toMatchObject({ tone: "warning", message: GENERATION_MESSAGES.incomplete, jobId: null });
  });

  it("an expired session navigates to sign-in", async () => {
    const h = harness([response(401, { error: "Unauthorized." })]);
    await h.run();
    expect(h.deps.navigate).toHaveBeenCalledWith(generationLoginLocation(POLICY));
    expect(h.deps.refresh).not.toHaveBeenCalled();
  });
});

describe("no provider or worker access from the browser", () => {
  it("the client modules reference only the generation route", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    for (const file of ["policy-generation-request.ts", "policy-generation-control.tsx"]) {
      const source = readFileSync(path.join(__dirname, file), "utf8");
      expect(source).not.toMatch(/openai|api\.openai|\/api\/cron|process-ai-jobs|CRON_SECRET|supabaseAdmin|service_role|@\/lib\/supabase/i);
      expect((source.match(/["'`]\/api\/[^"'`]*/g) ?? []).every((url) => url.slice(1) === "/api/ai/generate")).toBe(true);
    }
  });
});
