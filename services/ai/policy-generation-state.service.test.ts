import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createPackageListDb, RAW_DB_ERROR, RAW_NETWORK_ERROR, type Fault, type PackageListDb, type Row } from "@/test/mocks/package-list-db-fake";

/**
 * R10.3-2C.5 read-only policy generation-state service, against the in-memory company-scoped Supabase
 * fake: the RLS client sees only the caller's company; the service-role client ("service", bypass) is
 * recorded so its use can be checked. Writes and RPCs are tripwires.
 */

const mockState: { db: PackageListDb | null; company: string | null } = { db: null, company: null };
const mockReport = jest.fn();

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("rls", mockState.company)),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: (table: string) => mockState.db!.client("service", "bypass").from(table) },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: (...args: unknown[]) => mockReport(...args) }));

import {
  ACTIVE_GENERATION_STATUSES,
  APPROVED_GENERATION_STATUSES,
  FINISHED_GENERATION_STATUSES,
  PolicyGenerationStateReadError,
  readPolicyGenerationStates,
} from "./policy-generation-state.service";

const A = "a1000000-0000-4000-8000-0000000000a1";
const B = "b2000000-0000-4000-8000-0000000000b2";
const POLICY = "a1000000-0000-4000-8000-00000000f001";
const OTHER_POLICY = "a1000000-0000-4000-8000-00000000f002";
const POLICY_B = "b2000000-0000-4000-8000-00000000f009";

const doc = (n: number) => `a1000000-0000-4000-8000-0000000d${String(n).padStart(4, "0")}`;
const D = {
  none: doc(1), held: doc(2), requested: doc(3), progress: doc(4), ready: doc(5), rejected: doc(6), failed: doc(7), cancelled: doc(8),
  approvedHidden: doc(9), publishedHidden: doc(10), twoActive: doc(11), badQueue: doc(12), failedAfterRejected: doc(13), otherPolicyDoc: doc(14),
};
let jobCounter = 0;
const jobId = () => `a1000000-0000-4000-8000-0000000j${String(++jobCounter).padStart(4, "0")}`.replace("j", "e");
function job(document: string, status: string, at: string, extra: Row = {}): Row {
  return {
    id: jobId(), company_id: A, policy_id: POLICY, policy_document_id: document, status, created_at: at, updated_at: at,
    generation_requested_at: status === "QUEUED" ? null : at, source_text_sha256: "ab".repeat(32), worker_token: "WORKER-TOKEN-MARKER", ...extra,
  };
}
const t = (day: number, hour = 0) => `2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00+00:00`;

let JOBS: Record<string, Row> = {};
function seed(): Record<string, Row[]> {
  jobCounter = 0;
  const jobs: Row[] = [];
  const add = (key: string, row: Row) => { JOBS[key] = row; jobs.push(row); return row; };
  JOBS = {};
  add("held", job(D.held, "QUEUED", t(10)));
  add("requested", job(D.requested, "QUEUED", t(10), { generation_requested_at: t(10, 1) }));
  add("progress", job(D.progress, "GENERATING", t(10)));
  add("readyOldRejected", job(D.ready, "REJECTED", t(9)));
  add("ready", job(D.ready, "READY_FOR_REVIEW", t(11)));
  add("rejectedOldFailed", job(D.rejected, "FAILED", t(8)));
  add("rejected", job(D.rejected, "REJECTED", t(12)));
  add("failed", job(D.failed, "FAILED", t(12)));
  add("cancelled", job(D.cancelled, "CANCELLED", t(12)));
  // An approved package hidden behind many newer jobs (more than any "recent jobs" window).
  add("approvedOld", job(D.approvedHidden, "APPROVED", t(1)));
  for (let i = 0; i < 25; i += 1) add(`approvedNewer${i}`, job(D.approvedHidden, i % 2 ? "FAILED" : "REJECTED", t(2 + (i % 20), i % 24)));
  add("approvedNewerHeld", job(D.approvedHidden, "QUEUED", t(25)));
  add("publishedOld", job(D.publishedHidden, "PUBLISHED", t(2)));
  add("publishedNewerReady", job(D.publishedHidden, "READY_FOR_REVIEW", t(20)));
  add("twoActiveA", job(D.twoActive, "QUEUED", t(10)));
  add("twoActiveB", job(D.twoActive, "ANALYZING", t(11)));
  add("badQueue", job(D.badQueue, "QUEUED", t(10), { generation_requested_at: "not-a-timestamp" }));
  add("rejectedFirst", job(D.failedAfterRejected, "REJECTED", t(10)));
  add("failedLater", job(D.failedAfterRejected, "FAILED", t(11)));
  // Same document id, other company: invisible to company A.
  add("foreign", { ...job(D.none, "APPROVED", t(5)), company_id: B, policy_id: POLICY_B });
  // Another document of the same policy, and another policy's document.
  add("otherDoc", job(doc(99), "APPROVED", t(5)));
  add("otherPolicy", { ...job(D.otherPolicyDoc, "APPROVED", t(5)), policy_id: OTHER_POLICY });
  return {
    policies: [
      { id: POLICY, company_id: A, title: "Ladder Policy" },
      { id: OTHER_POLICY, company_id: A, title: "Other Policy" },
      { id: POLICY_B, company_id: B, title: "B Policy" },
    ],
    policy_documents: [
      ...Object.values(D).filter((id) => id !== D.otherPolicyDoc).map((id) => ({ id, company_id: A, policy_id: POLICY })),
      { id: doc(99), company_id: A, policy_id: POLICY },
      { id: D.otherPolicyDoc, company_id: A, policy_id: OTHER_POLICY },
    ],
    ai_generation_jobs: jobs,
  };
}

async function read(documentIds: string[], options: { company?: string; policyId?: string; faults?: Fault[] } = {}) {
  mockState.db = createPackageListDb(seed(), { faults: options.faults });
  mockState.company = options.company ?? A;
  return readPolicyGenerationStates({ verifiedCompanyId: options.company ?? A, policyId: options.policyId ?? POLICY, documentIds });
}
const stateOf = async (document: string) => {
  const result = await read([document]);
  if (result.kind !== "found") throw new Error("not found");
  return result.documents[0];
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("classification", () => {
  it.each<[string, keyof typeof D, string, string | null]>([
    ["no job", "none", "NO_JOB", null],
    ["a held job", "held", "HELD", "held"],
    ["a requested job", "requested", "REQUESTED", "requested"],
    ["an in-progress job", "progress", "IN_PROGRESS", "progress"],
    ["a ready-for-review job (over an older rejection)", "ready", "READY_FOR_REVIEW", "ready"],
    ["a rejected job (over an older failure)", "rejected", "REJECTED", "rejected"],
    ["a failed job", "failed", "FAILED", "failed"],
    ["a cancelled job", "cancelled", "CANCELLED", "cancelled"],
  ])("%s", async (_name, key, state, job) => {
    expect(await stateOf(D[key])).toEqual({ documentId: D[key], state, jobId: job ? JOBS[job].id : null });
  });

  it("an approved package hidden behind 26 newer jobs (including a held one) still blocks generation", async () => {
    expect(await stateOf(D.approvedHidden)).toEqual({ documentId: D.approvedHidden, state: "APPROVED_OR_PUBLISHED", jobId: JOBS.approvedOld.id });
  });

  it("a published package hidden behind a newer ready-for-review job still blocks generation", async () => {
    expect(await stateOf(D.publishedHidden)).toEqual({ documentId: D.publishedHidden, state: "APPROVED_OR_PUBLISHED", jobId: JOBS.publishedOld.id });
  });

  it("among finished jobs the newest decides (deterministic)", async () => {
    expect((await stateOf(D.failedAfterRejected)).state).toBe("FAILED");
    expect((await stateOf(D.rejected)).state).toBe("REJECTED");
  });

  it("classifies many documents in one call, in the requested order", async () => {
    const ids = [D.ready, D.none, D.held];
    const result = await read(ids);
    expect(result.kind === "found" ? result.documents.map((d) => [d.documentId, d.state]) : null).toEqual([[D.ready, "READY_FOR_REVIEW"], [D.none, "NO_JOB"], [D.held, "HELD"]]);
  });

  it("returns only documentId, state and jobId", async () => {
    const result = await read(Object.values(D));
    if (result.kind !== "found") throw new Error("not found");
    for (const entry of result.documents) expect(Object.keys(entry).sort()).toEqual(["documentId", "jobId", "state"]);
    expect(JSON.stringify(result)).not.toMatch(/WORKER-TOKEN-MARKER|abab|generation_requested_at|source_text/);
  });
});

describe("failing closed", () => {
  it("two active jobs for one document are inconsistent: no state that offers an action, and a report without data", async () => {
    expect(await stateOf(D.twoActive)).toEqual({ documentId: D.twoActive, state: "INCONSISTENT", jobId: null });
    expect(mockReport).toHaveBeenCalledTimes(1);
    const [error, context] = mockReport.mock.calls[0] as [Error, Record<string, unknown>];
    expect(error.message).toBe("Policy generation state inconsistent.");
    expect(context).toEqual({ component: "ai", operation: "policy_generation_state", error_code: "multiple_active_jobs" });
  });

  it("an unreadable queue value is inconsistent", async () => {
    expect((await stateOf(D.badQueue)).state).toBe("INCONSISTENT");
    expect(mockReport.mock.calls[0][1]).toMatchObject({ error_code: "queue_value_invalid" });
  });

  it("a read failure throws a fixed error, never the database's", async () => {
    for (const fault of [{ table: "ai_generation_jobs", kind: "error" }, { table: "ai_generation_jobs", kind: "throw" }, { table: "policies", kind: "error" }, { table: "policy_documents", kind: "throw" }] as Fault[]) {
      const error = await read([D.held], { faults: [fault] }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PolicyGenerationStateReadError);
      expect((error as Error).message).toMatch(/^Policy generation state read failed \([a-z]+\)\.$/);
      expect(String((error as Error).message)).not.toContain(RAW_DB_ERROR);
      expect(String((error as Error).message)).not.toContain(RAW_NETWORK_ERROR);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    }
  });

  it("a queue (service role) read failure also throws, rather than guessing held or requested", async () => {
    await expect(read([D.held], { faults: [{ client: "service", table: "ai_generation_jobs", kind: "error" }] })).rejects.toBeInstanceOf(PolicyGenerationStateReadError);
  });
});

describe("isolation and access", () => {
  it("another company's jobs on the same document id are invisible", async () => {
    expect((await stateOf(D.none)).state).toBe("NO_JOB");
  });

  it("another company's administrator gets not_found for this policy, and no job is read", async () => {
    const result = await read([D.approvedHidden], { company: B });
    expect(result).toEqual({ kind: "not_found" });
    expect(mockState.db!.calls.filter((call) => call.table === "ai_generation_jobs")).toHaveLength(0);
  });

  it("a missing or malformed policy is not_found; a malformed company id is refused", async () => {
    expect(await read([D.held], { policyId: "a1000000-0000-4000-8000-00000000ffff" })).toEqual({ kind: "not_found" });
    expect(await read([D.held], { policyId: "not-a-uuid" })).toEqual({ kind: "not_found" });
    await expect(readPolicyGenerationStates({ verifiedCompanyId: "x", policyId: POLICY, documentIds: [] })).rejects.toBeInstanceOf(PolicyGenerationStateReadError);
  });

  it("documents of another policy, and malformed ids, are not classified", async () => {
    const result = await read([D.otherPolicyDoc, "not-a-uuid", D.none]);
    expect(result.kind === "found" ? result.documents.map((d) => d.documentId) : null).toEqual([D.none]);
  });

  it("another document's approved job does not affect this document", async () => {
    expect((await stateOf(D.none)).state).toBe("NO_JOB");
  });

  it("every job read is filtered by company, policy and document, and uses only granted columns", async () => {
    await read([D.ready]);
    const jobReads = mockState.db!.calls.filter((call) => call.client === "rls" && call.table === "ai_generation_jobs");
    expect(jobReads).toHaveLength(3);
    for (const call of jobReads) {
      expect(call.columns).toBe("id, company_id, policy_id, policy_document_id, status, created_at");
      expect(call.filters).toEqual(expect.arrayContaining([["eq", "company_id", A], ["eq", "policy_id", POLICY], ["eq", "policy_document_id", D.ready]]));
    }
    const statuses = jobReads.map((call) => (call.filters.find(([op, column]) => op === "in" && column === "status")![2] as string[]).join(","));
    expect(statuses.sort()).toEqual([APPROVED_GENERATION_STATUSES.join(","), ACTIVE_GENERATION_STATUSES.join(","), FINISHED_GENERATION_STATUSES.join(",")].sort());
    expect(jobReads.find((call) => call.filters.some(([, , value]) => Array.isArray(value) && value.includes("APPROVED")))!.limit).toBe(1);
  });

  it("the service role reads only generation_requested_at, only for the authorised QUEUED job ids, filtered by company", async () => {
    await read([D.held, D.requested, D.ready, D.none, D.failed]);
    const serviceCalls = mockState.db!.calls.filter((call) => call.client === "service");
    expect(serviceCalls).toHaveLength(1);
    expect(serviceCalls[0]).toMatchObject({ table: "ai_generation_jobs", columns: "id, company_id, generation_requested_at" });
    expect(serviceCalls[0].filters).toEqual([["eq", "company_id", A], ["in", "id", [JOBS.held.id, JOBS.requested.id]]]);
  });

  it("the service role is not used at all when no QUEUED job was found", async () => {
    await read([D.ready, D.failed, D.none]);
    expect(mockState.db!.calls.filter((call) => call.client === "service")).toHaveLength(0);
  });

  it("never writes", async () => {
    await read(Object.values(D));
    expect(mockState.db!.writes).toEqual([]);
  });
});

describe("status coverage", () => {
  it("the three status groups are exactly the statuses the database allows (migration 017)", () => {
    const sql = readFileSync(path.join(process.cwd(), "supabase/migrations/017_phase8_legacy_job_safety.sql"), "utf8");
    const match = /ai_generation_jobs_status_check\s+CHECK \(status IN \(([^)]*)\)\)/.exec(sql);
    expect(match).not.toBeNull();
    const allowed = match![1].split(",").map((value) => value.trim().replace(/'/g, "")).sort();
    expect([...APPROVED_GENERATION_STATUSES, ...ACTIVE_GENERATION_STATUSES, ...FINISHED_GENERATION_STATUSES].sort()).toEqual(allowed);
  });

  it("the active statuses are the generation route's reuse statuses (ai-job.service.ts)", () => {
    const source = readFileSync(path.join(process.cwd(), "services/ai/ai-job.service.ts"), "utf8");
    const match = /const ACTIVE_JOB_STATUSES = \[([^\]]*)\]/.exec(source);
    expect(match![1].split(",").map((value) => value.trim().replace(/"/g, ""))).toEqual([...ACTIVE_GENERATION_STATUSES]);
  });
});
