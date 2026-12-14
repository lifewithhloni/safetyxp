import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import { createPackageListDb, type PackageListDb, type Row } from "@/test/mocks/package-list-db-fake";

/**
 * Phase 10 Stage R10.3-2B.2: package decision integrity of GET /api/ai/packages (latest decision) and
 * GET /api/ai/packages/[jobId]/history. The real routes and services run on the in-memory PostgREST fake
 * (RLS by company); the real-PostgREST runs are the scratchpad r10321 harness.
 *
 * Defect 1 (R10.3-2B.1): one page-wide event read let a few jobs' newer events starve other jobs.
 * Defect 2 (R10.3-2B.1): the list accepted events the history rejected, and ignored the job's status.
 */

const mockState: { db: PackageListDb | null; profile: Row | null } = { db: null, profile: null };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("rls", (mockState.profile?.company_id as string | undefined) ?? null)),
  getCurrentProfile: jest.fn(async () => mockState.profile),
}));
jest.mock("@/lib/supabase/admin", () => ({
  get supabaseAdmin() {
    return mockState.db!.client("service", "bypass");
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { PACKAGE_DECISION_EVENT_COLUMNS } from "@/services/ai/package-decision-events";
import { PACKAGE_DECISION_EVENTS_PER_JOB } from "@/services/ai/ai-package-list.service";
import { GET as LIST } from "./route";
import { GET as HISTORY } from "./[jobId]/history/route";

const A = "c1000000-0000-4000-8000-0000000000a1";
const B = "c2000000-0000-4000-8000-0000000000b2";
const POLICY = "c1000000-0000-4000-8000-00000000f001";
const DOC = "c1000000-0000-4000-8000-00000000d001";
const ADMIN = { id: "c1000000-0000-4000-8000-0000000000e1", company_id: A, role: "admin", first_name: "Ada", last_name: "Admin" };
const ADMIN_B = { id: "c2000000-0000-4000-8000-0000000000e9", company_id: B, role: "admin", first_name: "Bob", last_name: "Bee" };
const PIN = "cd".repeat(32);
const DIGEST = "ef".repeat(32);

const jobId = (n: number) => `c1000000-0000-4000-8000-${(0x100000 + n).toString(16).padStart(12, "0")}`;
const created = (n: number) => `2026-11-10T${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}:00+00:00`;
let eventCounter = 0;
const eventId = () => `c1000000-0000-4000-8000-${(0xe00000 + ++eventCounter).toString(16).padStart(12, "0")}`;

function job(n: number, status: string): Row {
  return { id: jobId(n), company_id: A, policy_id: POLICY, policy_document_id: DOC, status, created_at: created(n), updated_at: created(n), source_text_sha256: PIN };
}

/** A migration 038-shaped event (raw JSON metadata as stored; the fake renders ->> as text). */
function event(entity: string, decision: "approved" | "rejected", at: string, metaPatch: Row = {}, rowPatch: Row = {}): Row {
  const approved = decision === "approved";
  return {
    id: eventId(), company_id: A, user_id: ADMIN.id, action: approved ? "AI Generation Package Approved" : "AI Generation Package Rejected",
    entity_type: "ai_generation_package", entity_id: entity, created_at: at,
    metadata: {
      requestId: eventId(), packageDigest: DIGEST, sourceTextSha256: PIN, contentIds: { summary: eventId() },
      decision, fromStatus: "UNDER_REVIEW", toStatus: approved ? "APPROVED" : "REJECTED", jobStatus: approved ? "APPROVED" : "REJECTED",
      contentCount: 9, groundingWarningCount: approved ? 0 : null, groundingAcknowledged: false,
      rejectionReason: approved ? null : "The quiz contradicts section 2 of the policy.", ...metaPatch,
    },
    ...rowPatch,
  };
}

const STATUSES = ["APPROVED", "REJECTED", "PUBLISHED"] as const;
const decisionOf = (status: string) => (status === "REJECTED" ? "rejected" : "approved");
const opposite = (d: string) => (d === "approved" ? "rejected" : "approved");
const dec = (m: number) => `2026-12-0${1 + Math.floor(m / 1440)}T${String(Math.floor((m % 1440) / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00+00:00`;

/**
 * 58 decided jobs (created_at ascending with n, so the list shows 57 ... 0; limit 50 puts 57..8 on page 1).
 *   n 48-57 "hot": 30 newer events each (valid, compatible), the newest page-1 jobs.
 *   n 8-47: one valid 038 decision each (old), compatible with the status.
 *   n 0-1: no events. n 2-3: 3 newer malformed events, then an old valid decision.
 *   n 4: REJECTED with a newer malformed approval. n 5: APPROVED with a newer malformed rejection.
 *   n 6: 12 newer malformed events (more than the per-job bound) before an old valid decision.
 *   n 7: a valid decision plus a company-B event (same entity id) and a legacy per-row event, both newer.
 */
function starvationSeed() {
  const jobs: Row[] = [];
  const events: Row[] = [];
  const expected = new Map<string, { decision: string; decidedAt: string } | null>();
  for (let n = 0; n < 58; n += 1) {
    const status = n === 4 ? "REJECTED" : n === 5 ? "APPROVED" : STATUSES[n % 3];
    jobs.push(job(n, status));
    const d = decisionOf(status);
    const old = `2026-11-11T00:${String(n).padStart(2, "0")}:00+00:00`;
    if (n >= 48) {
      for (let k = 0; k < 30; k += 1) events.push(event(jobId(n), d, dec(n * 30 + k)));
      expected.set(jobId(n), { decision: d, decidedAt: dec(n * 30 + 29) });
    } else if (n >= 8) {
      events.push(event(jobId(n), d, old));
      expected.set(jobId(n), { decision: d, decidedAt: old });
    } else if (n <= 1) {
      expected.set(jobId(n), null);
    } else if (n <= 3) {
      events.push(event(jobId(n), d, old));
      events.push(event(jobId(n), d, dec(5000 + n * 10), { groundingAcknowledged: "yes" }));
      events.push(event(jobId(n), d, dec(5001 + n * 10), { jobStatus: null }));
      events.push(event(jobId(n), d, dec(5002 + n * 10), { decision: opposite(d) }));
      expected.set(jobId(n), { decision: d, decidedAt: old });
    } else if (n === 4 || n === 5) {
      events.push(event(jobId(n), d, old));
      events.push(event(jobId(n), opposite(d) as "approved" | "rejected", dec(6000 + n), opposite(d) === "approved" ? { groundingAcknowledged: "yes" } : { rejectionReason: "short" }));
      expected.set(jobId(n), { decision: d, decidedAt: old });
    } else if (n === 6) {
      events.push(event(jobId(n), d, old));
      for (let k = 0; k < 12; k += 1) events.push(event(jobId(n), d, dec(7000 + k), { contentCount: 8 }));
      expected.set(jobId(n), null); // fails closed past the per-job bound
    } else {
      events.push(event(jobId(n), d, old));
      events.push(event(jobId(n), opposite(d) as "approved" | "rejected", dec(8000), {}, { company_id: B, user_id: ADMIN_B.id }));
      events.push(event(jobId(n), opposite(d) as "approved" | "rejected", dec(8001), {}, { entity_type: "generated_content" }));
      expected.set(jobId(n), { decision: d, decidedAt: old });
    }
  }
  return { jobs, events, expected };
}

function install(jobs: Row[], events: Row[]) {
  mockState.db = createPackageListDb({
    ai_generation_jobs: jobs,
    audit_logs: events,
    generated_content: [],
    policies: [{ id: POLICY, company_id: A, title: "Policy A" }],
    policy_documents: [{ id: DOC, company_id: A, file_name: "a.pdf", storage_path: "secret/path.pdf" }],
    profiles: [{ ...ADMIN }, { ...ADMIN_B }],
  });
  return mockState.db;
}

let ip = 0;
async function list(query: string) {
  const response = await LIST(new NextRequest(`https://example.com/api/ai/packages${query}`, { headers: { "x-forwarded-for": `198.51.${Math.floor(++ip / 250)}.${ip % 250}` } }));
  expect(response.status).toBe(200);
  const text = await response.text();
  return { body: JSON.parse(text) as { packages: Array<{ jobId: string; status: string; latestDecision: Row | null }>; pagination: { nextCursor: string | null } }, text };
}
async function history(id: string) {
  const response = await HISTORY(new NextRequest(`https://example.com/api/ai/packages/${id}/history`, { headers: { "x-forwarded-for": `198.52.${Math.floor(++ip / 250)}.${ip % 250}` } }),
    { params: Promise.resolve({ jobId: id }) });
  expect(response.status).toBe(200);
  return JSON.parse(await response.text()) as { events: Row[]; omittedEventCount: number };
}

beforeEach(() => {
  mockState.profile = ADMIN;
});

describe("Defect 1: no event starvation", () => {
  it("every job's latest valid decision is found across two pages, whatever other jobs' event volume", async () => {
    const { jobs, events, expected } = starvationSeed();
    const db = install(jobs, events);
    const seen = new Map<string, Row | null>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const callsBefore = db.calls.length;
      const { body, text } = await list(`?view=decided&limit=50${cursor ? `&cursor=${cursor}` : ""}`);
      for (const item of body.packages) seen.set(item.jobId, item.latestDecision);
      cursor = body.pagination.nextCursor;
      pages += 1;
      // Bounded: one decision read per decided job on the page, each limited, filtered and ordered.
      const audit = db.calls.slice(callsBefore).filter((c) => c.table === "audit_logs");
      expect(audit).toHaveLength(body.packages.length);
      for (const c of audit) {
        expect(c.columns).toBe(PACKAGE_DECISION_EVENT_COLUMNS);
        expect(c.limit).toBe(PACKAGE_DECISION_EVENTS_PER_JOB);
        expect(c.orders).toEqual([["created_at", false], ["id", false]]);
        expect(c.filters.slice(0, 3)).toEqual([["eq", "company_id", A], ["eq", "entity_type", "ai_generation_package"], ["eq", "entity_id", expect.any(String)]]);
        expect(c.filters[3]).toEqual(["in", "action", ["AI Generation Package Approved", "AI Generation Package Rejected"]]);
      }
      expect(new Set(audit.map((c) => c.filters[2][2]))).toEqual(new Set(body.packages.map((p) => p.jobId)));
      expect(text).not.toContain(DIGEST);
      expect(text).not.toContain(PIN);
      expect(text).not.toContain(ADMIN_B.id);
    } while (cursor && pages < 5);
    expect(pages).toBe(2);
    expect(seen.size).toBe(58);
    for (const [id, want] of expected) {
      const got = seen.get(id) ?? null;
      expect([id, got ? { decision: got.decision, decidedAt: got.decidedAt } : null]).toEqual([id, want]);
    }
    expect([...seen.values()].filter((d) => d && d.reviewerName !== "Ada Admin")).toEqual([]);
  });

  it("outcome only: every older job with one valid decision shows it on a page shared with high-volume jobs", async () => {
    const { jobs, events, expected } = starvationSeed();
    install(jobs, events);
    const { body } = await list("?view=decided&limit=50");
    const starved = body.packages.filter((p) => expected.get(p.jobId) !== null && p.latestDecision === null).map((p) => p.jobId);
    expect(starved).toEqual([]);
    const wrong = body.packages.filter((p) => p.latestDecision && p.latestDecision.decision !== expected.get(p.jobId)?.decision).map((p) => p.jobId);
    expect(wrong).toEqual([]);
  });

  it("the old page-wide bound would have starved: the 10 hot jobs alone hold 300 newer events, more than any page-wide 4 x 50 limit", () => {
    const { events } = starvationSeed();
    const hot = events.filter((e) => String(e.created_at).startsWith("2026-12") && (e.metadata as Row).contentCount === 9 && e.company_id === A && e.entity_type === "ai_generation_package");
    expect(hot.length).toBeGreaterThan(4 * 50);
  });
});

describe("Defect 2: list and history agree on validity", () => {
  const CASES: Array<[string, "approved" | "rejected", Row, Row, boolean]> = [
    ["valid approval", "approved", {}, {}, true],
    ["valid acknowledged approval", "approved", { groundingWarningCount: 2, groundingAcknowledged: true }, {}, true],
    ["valid rejection", "rejected", {}, {}, true],
    ["missing decision", "approved", { decision: undefined }, {}, false],
    ["invalid decision", "approved", { decision: "rejected" }, {}, false],
    ["invalid action", "approved", {}, { action: "AI Generation Package Published" }, false],
    ["invalid from-status", "rejected", { fromStatus: "APPROVED" }, {}, false],
    ["invalid to-status", "approved", { toStatus: "REJECTED" }, {}, false],
    ["missing required metadata (jobStatus)", "approved", { jobStatus: undefined }, {}, false],
    ["missing required metadata (contentCount)", "rejected", { contentCount: undefined }, {}, false],
    ["malformed grounding acknowledgement", "approved", { groundingAcknowledged: "yes" }, {}, false],
    ["malformed warning count", "approved", { groundingWarningCount: -1 }, {}, false],
    ["rejection with a warning count", "rejected", { groundingWarningCount: 0 }, {}, false],
    ["invalid rejection reason", "rejected", { rejectionReason: "short" }, {}, false],
    ["wrong entity type", "approved", {}, { entity_type: "generated_content" }, false],
    ["wrong job id", "approved", {}, { entity_id: "c1000000-0000-4000-8000-0000000fffff" }, false],
    ["wrong company id", "approved", {}, { company_id: B }, false],
    ["invalid timestamp", "approved", {}, { created_at: "2026-11-11 00:00:00" }, false],
  ];

  it.each(CASES.map((c, i) => [i, ...c] as const))("%i %s", async (i, _name, decision, meta, row, valid) => {
    const n = 200 + i;
    const status = decision === "approved" ? "APPROVED" : "REJECTED";
    install([job(n, status)], [event(jobId(n), decision, "2026-11-11T00:00:00+00:00", meta, row)]);
    const listed = (await list("?view=decided")).body.packages.find((p) => p.jobId === jobId(n))!;
    const h = await history(jobId(n));
    expect({ list: listed.latestDecision !== null, history: h.events.length === 1 }).toEqual({ list: valid, history: valid });
    if (valid) {
      expect(listed.latestDecision).toEqual({
        decision: h.events[0].decision, fromStatus: h.events[0].fromStatus, toStatus: h.events[0].toStatus, decidedAt: h.events[0].decidedAt,
        reviewerName: h.events[0].reviewerName,
      });
    }
  });
});

describe("status compatibility through the list route", () => {
  it.each([
    ["APPROVED", "approved", "decided", "approved"],
    ["PUBLISHED", "approved", "decided", "approved"],
    ["REJECTED", "rejected", "decided", "rejected"],
    ["REJECTED", "approved", "decided", null],
    ["APPROVED", "rejected", "decided", null],
    ["PUBLISHED", "rejected", "decided", null],
    ["READY_FOR_REVIEW", "approved", "review", null],
    ["READY_FOR_REVIEW", "rejected", "review", null],
    ["QUEUED", "approved", "in_progress", null],
    ["ANALYZING", "rejected", "in_progress", null],
    ["GENERATING", "approved", "in_progress", null],
    ["VALIDATING", "approved", "in_progress", null],
  ] as Array<[string, "approved" | "rejected", string, string | null]>)("%s job with an %s event (%s view) -> %s", async (status, decision, view, want) => {
    const db = install([job(300, status)], [event(jobId(300), decision, "2026-11-11T00:00:00+00:00")]);
    if (status === "QUEUED") db.calls.length = 0;
    const listed = (await list(`?view=${view}`)).body.packages;
    expect(listed.map((p) => p.jobId)).toEqual([jobId(300)]);
    expect(listed[0].latestDecision?.decision ?? null).toBe(want);
    // Statuses without a final decision read no audit events at all.
    if (view !== "decided") expect(db.calls.filter((c) => c.table === "audit_logs")).toHaveLength(0);
  });

  it("FAILED and CANCELLED jobs with old decision events are in no view (and show no decision)", async () => {
    install([job(310, "FAILED"), job(311, "CANCELLED")], [event(jobId(310), "approved", "2026-11-11T00:00:00+00:00"), event(jobId(311), "rejected", "2026-11-11T00:00:00+00:00")]);
    for (const view of ["review", "in_progress", "decided"]) expect((await list(`?view=${view}`)).body.packages).toEqual([]);
  });

  it("history still lists every valid event regardless of the job's status (it is a log, not a status display)", async () => {
    install([job(320, "REJECTED")], [event(jobId(320), "approved", "2026-11-11T00:00:00+00:00"), event(jobId(320), "rejected", "2026-11-11T01:00:00+00:00")]);
    expect((await list("?view=decided")).body.packages[0].latestDecision).toMatchObject({ decision: "rejected" });
    expect((await history(jobId(320))).events.map((e) => e.decision)).toEqual(["approved", "rejected"]);
  });
});

describe("company isolation of decision reads", () => {
  it("company B's admin reads no company A event, and company A's events never decide B's jobs", async () => {
    const bJob = { ...job(400, "APPROVED"), id: "c2000000-0000-4000-8000-000000000400", company_id: B };
    const db = install([job(401, "APPROVED"), bJob], [
      event(jobId(401), "approved", "2026-11-11T00:00:00+00:00"),
      event(bJob.id as string, "approved", "2026-11-11T00:00:00+00:00"), // company A row naming B's job
    ]);
    mockState.profile = ADMIN_B;
    const { body, text } = await list("?view=decided");
    expect(body.packages.map((p) => [p.jobId, p.latestDecision])).toEqual([[bJob.id, null]]);
    expect(text).not.toContain(jobId(401));
    for (const c of db.calls) expect(c.filters).toContainEqual(["eq", "company_id", B]);
  });
});
