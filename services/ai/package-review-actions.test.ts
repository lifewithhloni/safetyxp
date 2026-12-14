import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Phase 10 Stage R10.3-2B: behavioural regression for the shared package review-availability logic.
 *
 * The fake Supabase clients, fixtures and helpers below are copied verbatim from
 * ai-package-review.service.test.ts (an accepted R10.2-3 file that is not modified here). Every case of
 * the R10.3-2B section 6.6 matrix is driven through the real approveAiPackage / rejectAiPackage (the
 * enforcement path), and the same packages are read through the real readAiPackage to compare the
 * advisory `actions` field with what enforcement actually does.
 */

type Row = Record<string, unknown>;
type ClientKind = "user" | "admin";
type QueryResult = { data: unknown; error: unknown };
type RpcCall = { client: ClientKind; name: string; args: Record<string, unknown> };
type RpcAnswer = (args: Record<string, unknown>) => QueryResult | Promise<QueryResult>;
type FakeBuilder = {
  select: (columns: string) => FakeBuilder;
  eq: (column: string, value: unknown) => FakeBuilder;
  maybeSingle: () => Promise<QueryResult>;
  then: (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) => Promise<unknown>;
  insert: () => never;
  update: () => never;
  upsert: () => never;
  delete: () => never;
};

const USER_JOB_COLUMNS = new Set([
  "id", "company_id", "policy_id", "policy_document_id", "campaign_id", "created_by", "status", "last_message", "attempt_count", "created_at", "updated_at",
]);

function createFakeDb(seed: Record<string, Row[]>, options: { rlsCompanyId: string | null; readFault?: string }) {
  const tables = structuredClone(seed);
  const writes: string[] = [];
  const rpcCalls: RpcCall[] = [];
  const reads: Array<{ client: ClientKind; table: string; columns: string | null }> = [];

  function run(client: ClientKind, table: string, columns: string | null, filters: Array<[string, unknown]>, single: boolean): QueryResult {
    if (options.readFault === table) return { data: null, error: { code: "57014", message: "canceling statement; SELECT extracted_text" } };
    const cols = (columns ?? "*").split(",").map((column) => column.trim());
    if (client === "user" && table === "ai_generation_jobs" && cols.some((column) => !USER_JOB_COLUMNS.has(column))) {
      return { data: null, error: { code: "42501", message: "permission denied for table ai_generation_jobs" } };
    }
    let rows = tables[table] ?? [];
    if (client === "user") rows = rows.filter((row) => options.rlsCompanyId !== null && row.company_id === options.rlsCompanyId);
    rows = rows.filter((row) => filters.every(([column, value]) => row[column] === value));
    const projected = rows.map((row) => Object.fromEntries(cols.map((column) => [column, row[column]])));
    if (!single) return { data: projected, error: null };
    if (projected.length > 1) return { data: null, error: { code: "PGRST116", message: "multiple rows returned" } };
    return { data: projected[0] ?? null, error: null };
  }

  function client(kind: ClientKind) {
    return {
      from(table: string): FakeBuilder {
        let columns: string | null = null;
        const filters: Array<[string, unknown]> = [];
        const write = (op: string) => (): never => {
          writes.push(`${kind}:${op}:${table}`);
          throw new Error("write attempted");
        };
        const builder: FakeBuilder = {
          select(selected) { columns = selected; reads.push({ client: kind, table, columns: selected }); return builder; },
          eq(column, value) { filters.push([column, value]); return builder; },
          maybeSingle: async () => run(kind, table, columns, filters, true),
          then: (resolve, reject) => Promise.resolve().then(() => run(kind, table, columns, filters, false)).then(resolve, reject),
          insert: write("insert"),
          update: write("update"),
          upsert: write("upsert"),
          delete: write("delete"),
        };
        return builder;
      },
      async rpc(name: string, args: Record<string, unknown>) {
        rpcCalls.push({ client: kind, name, args: structuredClone(args) });
        if (name !== "review_ai_generation_package") {
          writes.push(`${kind}:rpc:${name}`);
          throw new Error("unexpected rpc");
        }
        return mockState.rpc(args);
      },
    };
  }

  return { client, writes, rpcCalls, reads };
}

type FakeDb = ReturnType<typeof createFakeDb>;

/** The migration 038 success shape for these arguments. */
const committed = (args: Record<string, unknown>, replayed = false): QueryResult => {
  const approve = args.p_action === "approve";
  return {
    data: {
      requestId: args.p_request_id, jobId: args.p_job_id, decision: approve ? "approved" : "rejected",
      status: approve ? "APPROVED" : "REJECTED", jobStatus: approve ? "APPROVED" : "REJECTED",
      packageDigest: args.p_package_digest, contentCount: 9, auditLogId: "e1000000-0000-4000-8000-0000000000e1", replayed,
    },
    error: null,
  };
};
const dbError = (message: string, code = "P0001"): QueryResult => ({ data: null, error: { code, message, details: "secret detail", hint: "" } });

const mockState: { db: FakeDb | null; rpc: RpcAnswer } = { db: null, rpc: (args) => committed(args) };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("user")),
  getCurrentProfile: jest.fn(),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockState.db!.client("admin").from(table),
    rpc: (name: string, args: Record<string, unknown>) => mockState.db!.client("admin").rpc(name, args),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/ai/ai-provider-factory", () => ({
  getAIProvider: jest.fn(() => { throw new Error("provider must not be used"); }),
  assertAIProviderConfiguration: jest.fn(),
  resolveAIProviderConfig: jest.fn(),
  AIProviderConfigurationError: class extends Error {},
}));

import { buildGeneratedContentEntries } from "@/services/ai/ai-job.service";
import type { AiGeneratedPayload, ContentGroundingResult } from "@/services/ai/ai-schemas";
import { computePackageDigest, readAiPackage } from "@/services/ai/ai-package-read.service";
import { provenanceFromJobPin } from "@/services/ai/generated-content-provenance";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import {
  AiPackageReviewError,
  approveAiPackage,
  rejectAiPackage,
  type AiPackageReviewErrorCode,
  type VerifiedReviewer,
} from "./ai-package-review.service";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COMPANY_A = "a1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "b2000000-0000-4000-8000-0000000000b2";
const POLICY_A = "a1000000-0000-4000-8000-00000000f001";
const POLICY_B = "b2000000-0000-4000-8000-00000000f002";
const DOC_A = "a1000000-0000-4000-8000-00000000d001";
const DOC_B = "b2000000-0000-4000-8000-00000000d002";
const JOB_A = "a1000000-0000-4000-8000-00000000a001";
const JOB_B = "b2000000-0000-4000-8000-00000000b001";
const ADMIN_A = "a1000000-0000-4000-8000-0000000000c1";
const STORAGE_PATH_A = `${COMPANY_A}/policies/${POLICY_A}/documents/${DOC_A}/warehouse-handbook.pdf`;
const GENERATED_AT = "2026-11-16T08:00:00.000Z";
const CREATED_AT = "2026-11-16T08:00:01.000Z";

const SOURCE_TEXT = [
  "1. Purpose and Scope",
  "This policy applies to every employee working on the warehouse floor.",
  "Report all safety hazards immediately",
  "Keep emergency exits clear at all times",
  "FULL-SOURCE-TEXT-MARKER: the complete policy text continues here.",
].join("\n");
const CHANGED_TEXT = `${SOURCE_TEXT}\nForklifts may be parked in front of the north exit.`;
const REASON = "The quiz questions do not match the policy text.";
const WARNINGS = [{ severity: "warning" as const, message: "Slightly paraphrased." }, { severity: "warning" as const, message: "Section inferred." }];

const reference = (doc = DOC_A) => ({
  sourceDocumentId: doc, sourceSection: "1. Purpose and Scope", sourcePage: 1,
  sourceExcerpt: "This policy applies to every employee working on the warehouse floor.", sourceReference: "Policy - 1. Purpose and Scope",
});

function payload(grounding: Partial<ContentGroundingResult> = {}, doc = DOC_A): AiGeneratedPayload {
  const ref = reference(doc);
  return {
    analysis: {
      title: "Warehouse Safety Policy", summary: "Rules for the warehouse floor.", topics: ["Hazards"],
      learningObjectives: ["Report hazards"], keyRules: ["Report all safety hazards immediately"],
      riskAreas: [], importantWarnings: [], sections: ["1. Purpose and Scope"], ambiguities: [],
    },
    summary: { shortSummary: "Report hazards and keep exits clear.", keyTakeaways: ["Report hazards"], importantWarnings: [] },
    learningObjectives: ["Report hazards immediately"],
    lessons: [{
      id: "lesson-1", title: "Hazard reporting", description: "How to report hazards.", content: "LESSON-BODY-MARKER Report hazards.",
      estimatedMinutes: 5, learningObjectives: ["Report hazards immediately"], order: 1, sourceReferences: [ref], status: "UNDER_REVIEW",
    }],
    quizQuestions: [{
      id: "quiz-1", question: "When are hazards reported?", options: ["Immediately", "Later"], correctAnswer: "Immediately",
      explanation: "Immediately.", difficulty: "Easy", xpReward: 10, sourceReference: ref, status: "UNDER_REVIEW",
    }],
    scenarios: [{
      id: "scenario-1", title: "Blocked exit", situation: "A pallet blocks an exit.", options: ["Move it", "Ignore it"],
      correctResponse: "Move it", explanation: "Exits stay clear.", learningObjective: "Keep exits clear",
      sourceReference: ref, xpReward: 20, status: "UNDER_REVIEW",
    }],
    flashcards: [{ id: "card-1", front: "Exits?", back: "Clear at all times.", category: "Exits", difficulty: "Easy", sourceReference: ref, status: "UNDER_REVIEW" }],
    keyRules: [{ id: "rule-1", rule: "Report all safety hazards immediately", category: "Hazards", sourceReference: ref, status: "UNDER_REVIEW" }],
    grounding: { grounded: true, confidence: 0.9, issues: [], sourceReferences: [ref], ...grounding },
  };
}

function contentRows(options: {
  jobId?: string; companyId?: string; policyId?: string; docId?: string; idPrefix?: string;
  grounding?: Partial<ContentGroundingResult>; pinText?: string; status?: string;
} = {}): Row[] {
  const pin = provenanceFromJobPin(sourcePinFor(options.pinText ?? SOURCE_TEXT))!;
  return buildGeneratedContentEntries(payload(options.grounding, options.docId ?? DOC_A), pin).map((entry, index) => {
    const content = { ...entry.content, generated_at: GENERATED_AT };
    return {
      id: `${options.idPrefix ?? "a1000000-0000-4000-8000-0000000c000"}${index + 1}`,
      job_id: options.jobId ?? JOB_A,
      company_id: options.companyId ?? COMPANY_A,
      policy_id: options.policyId ?? POLICY_A,
      campaign_id: null,
      source_document_id: options.docId ?? DOC_A,
      content_type: entry.content_type,
      status: options.status ?? "UNDER_REVIEW",
      content,
      content_sha256: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
      created_by: ADMIN_A,
      created_at: CREATED_AT,
      updated_at: CREATED_AT,
    };
  });
}

function seed(patch: { job?: Row; content?: Row[]; extraContent?: Row[]; document?: Row | null; policy?: Row | null } = {}): Record<string, Row[]> {
  return {
    ai_generation_jobs: [
      {
        id: JOB_A, company_id: COMPANY_A, policy_id: POLICY_A, policy_document_id: DOC_A, campaign_id: null, created_by: ADMIN_A,
        status: "READY_FOR_REVIEW", last_message: "Ready for review.", attempt_count: 1, created_at: CREATED_AT, updated_at: CREATED_AT,
        ...sourcePinFor(SOURCE_TEXT), ...patch.job,
      },
      {
        id: JOB_B, company_id: COMPANY_B, policy_id: POLICY_B, policy_document_id: DOC_B, campaign_id: null, created_by: ADMIN_A,
        status: "READY_FOR_REVIEW", last_message: null, attempt_count: 1, created_at: CREATED_AT, updated_at: CREATED_AT, ...sourcePinFor("B text"),
      },
    ],
    generated_content: [
      ...(patch.content ?? contentRows()),
      ...(patch.extraContent ?? []),
      ...contentRows({ jobId: JOB_B, companyId: COMPANY_B, policyId: POLICY_B, docId: DOC_B, idPrefix: "b2000000-0000-4000-8000-0000000c000", pinText: "B text" }),
    ],
    policies: [
      ...(patch.policy === null ? [] : [{ id: POLICY_A, company_id: COMPANY_A, title: "Warehouse Safety Policy", status: "draft", ...patch.policy }]),
      { id: POLICY_B, company_id: COMPANY_B, title: "B", status: "active" },
    ],
    policy_documents: [
      ...(patch.document === null ? [] : [{
        id: DOC_A, company_id: COMPANY_A, policy_id: POLICY_A, file_name: "warehouse-handbook.pdf", file_type: "application/pdf",
        file_size: 48213, page_count: 4, storage_path: STORAGE_PATH_A, ...readyV2Source(SOURCE_TEXT), ...patch.document,
      }]),
      { id: DOC_B, company_id: COMPANY_B, policy_id: POLICY_B, file_name: "b.pdf", storage_path: "b/secret.pdf", ...readyV2Source("B text") },
    ],
  };
}

function installDb(data: Record<string, Row[]> = seed(), options: { rlsCompanyId?: string | null; readFault?: string } = {}) {
  mockState.db = createFakeDb(data, { rlsCompanyId: options.rlsCompanyId === undefined ? COMPANY_A : options.rlsCompanyId, readFault: options.readFault });
  return mockState.db;
}

const digestOf = (rows: Row[] = contentRows(), jobId = JOB_A) =>
  computePackageDigest(jobId, rows.filter((row) => row.job_id === jobId).map((row) => ({ contentType: String(row.content_type), contentSha256: String(row.content_sha256) })))!;
const groundingHashOf = (rows: Row[]) => String(rows.find((row) => row.content_type === "grounding")!.content_sha256);

const ADMIN: VerifiedReviewer = { actorId: ADMIN_A, companyId: COMPANY_A, role: "admin" };

function approve(options: Partial<{ reviewer: VerifiedReviewer; jobId: string; requestId: string; packageDigest: string; ack: Parameters<typeof approveAiPackage>[0]["groundingAcknowledgement"] }> = {}) {
  return approveAiPackage({
    reviewer: options.reviewer ?? ADMIN,
    jobId: options.jobId ?? JOB_A,
    requestId: "requestId" in options ? options.requestId! : randomUUID(),
    packageDigest: options.packageDigest ?? digestOf(),
    groundingAcknowledgement: options.ack ?? null,
  });
}
function reject(options: Partial<{ reviewer: VerifiedReviewer; jobId: string; requestId: string; packageDigest: string; reason: string }> = {}) {
  return rejectAiPackage({
    reviewer: options.reviewer ?? ADMIN,
    jobId: options.jobId ?? JOB_A,
    requestId: "requestId" in options ? options.requestId! : randomUUID(),
    packageDigest: options.packageDigest ?? digestOf(),
    reason: options.reason ?? REASON,
  });
}

async function refusedWith(promise: Promise<unknown>, code: AiPackageReviewErrorCode) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(AiPackageReviewError);
  expect((error as AiPackageReviewError).code).toBe(code);
  return error as AiPackageReviewError;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.rpc = (args) => committed(args);
  installDb();
});

// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Section 6.6 matrix
// ---------------------------------------------------------------------------

type Outcome = { approve: string; reject: string; approveRpc: boolean; rejectRpc: boolean };

const decidedRows = (status: string) => contentRows().map((row) => ({ ...row, status }));
const WARNING_ROWS = contentRows({ grounding: { issues: WARNINGS } });
const BLOCKED_ROWS = contentRows({ grounding: { grounded: false } });
const DUPLICATE_ROWS = [...contentRows(), { ...contentRows()[3], id: "a1000000-0000-4000-8000-0000000c0099" }];
const MISSING_ROWS = contentRows().filter((row) => row.content_type !== "flashcards");
const PROVENANCE_ROWS = contentRows({ pinText: CHANGED_TEXT });
/** Phase 8 Task 2: complete, but migration 042 would refuse to copy it (two quiz questions share an id). */
const NOT_COPYABLE_ROWS = contentRows().map((row) => {
  if (row.content_type !== "quiz_questions") return row;
  const envelope = row.content as { data: Row[] };
  const content = { ...envelope, data: [envelope.data[0], envelope.data[0]] };
  return { ...row, content, content_sha256: createHash("sha256").update(JSON.stringify(content)).digest("hex") };
});

/** Each case: the database seed, the job, the digest the reviewer saw and, for approval, the acknowledgement sent. */
const CASES: Record<string, () => { data: Record<string, Row[]>; jobId?: string; digest: string; ack?: Parameters<typeof approveAiPackage>[0]["groundingAcknowledgement"] }> = {
  "valid approvable package": () => ({ data: seed(), digest: digestOf() }),
  "incomplete package (missing type)": () => ({ data: seed({ content: MISSING_ROWS }), digest: digestOf() }),
  "duplicate content type": () => ({ data: seed({ content: DUPLICATE_ROWS }), digest: digestOf() }),
  "content a campaign could not copy": () => ({ data: seed({ content: NOT_COPYABLE_ROWS }), digest: digestOf(NOT_COPYABLE_ROWS) }),
  "invalid provenance": () => ({ data: seed({ content: PROVENANCE_ROWS }), digest: digestOf(PROVENANCE_ROWS) }),
  "missing source": () => ({ data: seed({ document: null }), digest: digestOf() }),
  "changed source": () => ({ data: seed({ document: { ...readyV2Source(CHANGED_TEXT) } }), digest: digestOf() }),
  "archived policy": () => ({ data: seed({ policy: { status: "archived" } }), digest: digestOf() }),
  "grounding hard blocker": () => ({ data: seed({ content: BLOCKED_ROWS }), digest: digestOf(BLOCKED_ROWS) }),
  "grounding warnings, exact acknowledgement": () => ({ data: seed({ content: WARNING_ROWS }), digest: digestOf(WARNING_ROWS),
    ack: { acknowledged: true, groundingContentSha256: groundingHashOf(WARNING_ROWS), warningCount: 2 } }),
  "grounding warnings, missing acknowledgement": () => ({ data: seed({ content: WARNING_ROWS }), digest: digestOf(WARNING_ROWS) }),
  "mixed review statuses": () => ({ data: seed({ content: contentRows().map((row) => (row.content_type === "lessons" ? { ...row, status: "APPROVED" } : row)) }), digest: digestOf() }),
  "already approved package": () => ({ data: seed({ content: decidedRows("APPROVED"), job: { status: "APPROVED" } }), digest: digestOf() }),
  "already rejected package": () => ({ data: seed({ content: decidedRows("REJECTED"), job: { status: "REJECTED" } }), digest: digestOf() }),
  "changed package digest": () => ({ data: seed(), digest: "0".repeat(64) }),
  "cross-company package": () => ({ data: seed(), jobId: JOB_B, digest: digestOf(seed().generated_content, JOB_B) }),
};

/** The enforcement outcomes before the R10.3-2B extraction (recorded against the unmodified services). */
const EXPECTED: Record<string, Outcome> = {
  "valid approvable package": { approve: "success", reject: "success", approveRpc: true, rejectRpc: true },
  "incomplete package (missing type)": { approve: "package_invalid", reject: "package_invalid", approveRpc: false, rejectRpc: false },
  "duplicate content type": { approve: "package_invalid", reject: "package_invalid", approveRpc: false, rejectRpc: false },
  "content a campaign could not copy": { approve: "package_invalid", reject: "success", approveRpc: false, rejectRpc: true },
  "invalid provenance": { approve: "provenance_mismatch", reject: "success", approveRpc: false, rejectRpc: true },
  "missing source": { approve: "source_unavailable", reject: "success", approveRpc: false, rejectRpc: true },
  "changed source": { approve: "source_pin_mismatch", reject: "success", approveRpc: false, rejectRpc: true },
  "archived policy": { approve: "policy_not_approvable", reject: "success", approveRpc: false, rejectRpc: true },
  "grounding hard blocker": { approve: "grounding_blocked", reject: "success", approveRpc: false, rejectRpc: true },
  "grounding warnings, exact acknowledgement": { approve: "success", reject: "success", approveRpc: true, rejectRpc: true },
  "grounding warnings, missing acknowledgement": { approve: "grounding_acknowledgement_required", reject: "success", approveRpc: false, rejectRpc: true },
  "mixed review statuses": { approve: "package_not_reviewable", reject: "package_not_reviewable", approveRpc: false, rejectRpc: false },
  "already approved package": { approve: "package_not_reviewable", reject: "package_not_reviewable", approveRpc: true, rejectRpc: true },
  "already rejected package": { approve: "package_not_reviewable", reject: "package_not_reviewable", approveRpc: true, rejectRpc: true },
  "changed package digest": { approve: "package_changed", reject: "package_changed", approveRpc: false, rejectRpc: false },
  "cross-company package": { approve: "not_found", reject: "not_found", approveRpc: false, rejectRpc: false },
};

async function attempt(run: () => Promise<unknown>): Promise<{ result: string; rpc: boolean }> {
  const before = mockState.db!.rpcCalls.length;
  const result = await run().then(() => "success", (error: unknown) => (error instanceof AiPackageReviewError ? error.code : `unexpected:${String(error)}`));
  return { result, rpc: mockState.db!.rpcCalls.length > before };
}

async function enforcementOutcome(name: string): Promise<Outcome> {
  const make = CASES[name];
  const decided = name.startsWith("already ");
  // For already-decided packages the database answers the replay probe: it refuses a new decision.
  mockState.rpc = decided ? () => dbError("package_not_reviewable") : (args) => committed(args);
  let c = make();
  installDb(c.data);
  const a = await attempt(() => approve({ jobId: c.jobId, packageDigest: c.digest, ack: c.ack }));
  c = make();
  installDb(c.data);
  const r = await attempt(() => reject({ jobId: c.jobId, packageDigest: c.digest }));
  return { approve: a.result, reject: r.result, approveRpc: a.rpc, rejectRpc: r.rpc };
}

describe("R10.3-2B section 6.6: approve/reject enforcement is unchanged", () => {
  for (const name of Object.keys(CASES)) {
    it(name, async () => {
      expect(await enforcementOutcome(name)).toEqual(EXPECTED[name]);
    });
  }
});

/** The advisory actions the read view must show for each case (the request's digest, acknowledgement and reason are not known to it). */
const EXPECTED_ACTIONS: Record<string, { approve: string; reject: string } | "not_found"> = {
  "valid approvable package": { approve: "available", reject: "available" },
  "incomplete package (missing type)": { approve: "package_invalid", reject: "package_invalid" },
  "duplicate content type": { approve: "package_invalid", reject: "package_invalid" },
  "content a campaign could not copy": { approve: "package_invalid", reject: "available" },
  "invalid provenance": { approve: "provenance_mismatch", reject: "available" },
  "missing source": { approve: "source_unavailable", reject: "available" },
  "changed source": { approve: "source_pin_mismatch", reject: "available" },
  "archived policy": { approve: "policy_not_approvable", reject: "available" },
  "grounding hard blocker": { approve: "grounding_blocked", reject: "available" },
  "grounding warnings, exact acknowledgement": { approve: "available", reject: "available" },
  "grounding warnings, missing acknowledgement": { approve: "available", reject: "available" },
  "mixed review statuses": { approve: "package_not_reviewable", reject: "package_not_reviewable" },
  "already approved package": { approve: "package_not_reviewable", reject: "package_not_reviewable" },
  "already rejected package": { approve: "package_not_reviewable", reject: "package_not_reviewable" },
  "changed package digest": { approve: "available", reject: "available" },
  "cross-company package": "not_found",
};

/** Outcomes that depend on the request (or on the database's replay answer), which the read view cannot know. */
const REQUEST_DEPENDENT = new Set(["package_changed", "grounding_acknowledgement_required", "grounding_acknowledgement_mismatch", "grounding_acknowledgement_unexpected"]);

async function readActions(name: string) {
  const c = CASES[name]();
  installDb(c.data);
  const result = await readAiPackage({ jobId: c.jobId ?? JOB_A, verifiedCompanyId: COMPANY_A });
  if (result.kind !== "found") return "not_found" as const;
  const { approve: a, reject: r } = result.view.actions;
  return { approve: a.code, reject: r.code, approveAvailable: a.available, rejectAvailable: r.available, ack: result.view.groundingAcknowledgement.required };
}

describe("R10.3-2B: the read view's actions are the review service's own rules", () => {
  for (const name of Object.keys(CASES)) {
    it(name, async () => {
      const actions = await readActions(name);
      const expected = EXPECTED_ACTIONS[name];
      if (expected === "not_found") {
        expect(actions).toBe("not_found");
        return;
      }
      if (actions === "not_found") throw new Error("expected a package");
      expect({ approve: actions.approve, reject: actions.reject }).toEqual(expected);
      expect(actions.approveAvailable).toBe(expected.approve === "available");
      expect(actions.rejectAvailable).toBe(expected.reject === "available");

      // Agreement with enforcement: an action the view blocks is refused with that same code, and
      // an action it offers is either carried out or refused only for a request-dependent reason.
      const enforced = await enforcementOutcome(name);
      const decided = name.startsWith("already ");
      for (const [kind, code] of [["approve", actions.approve], ["reject", actions.reject]] as const) {
        const outcome = enforced[kind];
        if (code === "available") expect(outcome === "success" || REQUEST_DEPENDENT.has(outcome)).toBe(true);
        else expect(outcome).toBe(code);
        if (code !== "available" && !decided) expect(enforced[`${kind}Rpc` as const]).toBe(false);
      }
    });
  }

  it("an acknowledgement-required package offers approval and flags the acknowledgement", async () => {
    const actions = await readActions("grounding warnings, missing acknowledgement");
    if (actions === "not_found") throw new Error("expected a package");
    expect(actions.approveAvailable).toBe(true);
    expect(actions.ack).toBe(true);
  });

  it("both services use the one shared module (no second copy of the rules)", () => {
    const review = readFileSync(path.join(process.cwd(), "services/ai/ai-package-review.service.ts"), "utf8");
    const read = readFileSync(path.join(process.cwd(), "services/ai/ai-package-read.service.ts"), "utf8");
    expect(review).toMatch(/from "@\/services\/ai\/package-review-actions"/);
    expect(read).toMatch(/from "@\/services\/ai\/package-review-actions"/);
    for (const source of [review, read]) {
      expect(source).not.toMatch(/STRUCTURAL_REASONS|APPROVAL_REASON_CODES|GROUNDING_CONFIDENCE_THRESHOLD \|\||decision\.threshold !==/);
    }
  });

  it("an available action never weakens enforcement: a stale digest and a source change after load are still refused", async () => {
    installDb(seed());
    const before = await readAiPackage({ jobId: JOB_A, verifiedCompanyId: COMPANY_A });
    if (before.kind !== "found") throw new Error("expected a package");
    expect(before.view.actions.approve.available).toBe(true);
    // The source changes after the administrator loaded the package.
    installDb(seed({ document: { ...readyV2Source(CHANGED_TEXT) } }));
    await refusedWith(approve({ packageDigest: before.view.packageDigest! }), "source_pin_mismatch");
    // A digest the reviewer never saw is refused even though the view offers approval.
    installDb(seed());
    await refusedWith(approve({ packageDigest: "1".repeat(64) }), "package_changed");
    expect(mockState.db!.rpcCalls).toEqual([]);
  });

  it("replay and idempotency are unchanged: the same request id reaches the database with identical arguments", async () => {
    const requestId = randomUUID();
    await approve({ requestId });
    const first = mockState.db!.rpcCalls[0].args;
    installDb();
    mockState.rpc = (args) => committed(args, true);
    const replay = await approve({ requestId });
    expect(replay.replayed).toBe(true);
    expect(mockState.db!.rpcCalls[0].args).toEqual(first);
  });
});
