import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Phase 8 Stage R10.2-3: the package review service.
 *
 * The real service, the real R10.1B package read service, the real R10.1A evaluator and the real
 * R9.5 grounding evaluator run against an in-memory fake of the two Supabase clients (RLS by company,
 * migration 015's column grant on the job pin, column projection, write tripwires). The only RPC the
 * fake accepts is review_ai_generation_package; each call is recorded and answered by `mockState.rpc`.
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

import { reportServerError } from "@/lib/security/sentry-server";
import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { buildGeneratedContentEntries } from "@/services/ai/ai-job.service";
import type { AiGeneratedPayload, ContentGroundingResult } from "@/services/ai/ai-schemas";
import { computePackageDigest } from "@/services/ai/ai-package-read.service";
import { provenanceFromJobPin } from "@/services/ai/generated-content-provenance";
import { PACKAGE_CONTENT_TYPES } from "@/services/ai/package-review-eligibility";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import {
  AI_PACKAGE_REVIEW_DATABASE_CODES,
  AI_PACKAGE_REVIEW_HTTP_STATUS,
  AiPackageReviewError,
  aiPackageReviewErrorResponseBody,
  approveAiPackage,
  normaliseRejectionReason,
  parseApprovePackageBody,
  parseRejectPackageBody,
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
const PIN_HASH = sourcePinFor(SOURCE_TEXT).source_text_sha256;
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

function expectNoRpc() {
  expect(mockState.db!.rpcCalls).toEqual([]);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.rpc = (args) => committed(args);
  installDb();
});

// ---------------------------------------------------------------------------

describe("approval", () => {
  it("1 + 3 + 4. approves a valid package with exactly one RPC call, in the migration 038 parameter order, using the verified company", async () => {
    const requestId = randomUUID();
    const outcome = await approve({ requestId });
    expect(outcome).toEqual({
      jobId: JOB_A, requestId, decision: "approved", status: "APPROVED", jobStatus: "APPROVED", packageDigest: digestOf(), replayed: false,
    });
    const calls = mockState.db!.rpcCalls;
    expect(calls).toHaveLength(1);
    expect(calls[0].client).toBe("admin");
    expect(calls[0].name).toBe("review_ai_generation_package");
    expect(Object.keys(calls[0].args)).toEqual([
      "p_job_id", "p_actor_id", "p_action", "p_package_digest", "p_grounding_sha256", "p_grounding_warning_count", "p_rejection_reason", "p_request_id",
    ]);
    expect(calls[0].args).toEqual({
      p_job_id: JOB_A, p_actor_id: ADMIN_A, p_action: "approve", p_package_digest: digestOf(),
      p_grounding_sha256: null, p_grounding_warning_count: null, p_rejection_reason: null, p_request_id: requestId,
    });
    // The package was read through the RLS session scoped to the verified company.
    const jobRead = mockState.db!.reads.find((read) => read.client === "user" && read.table === "ai_generation_jobs");
    expect(jobRead).toBeDefined();
  });

  it("the RPC signature named here matches migration 038 exactly", () => {
    const sql = readFileSync(path.join(process.cwd(), "supabase/migrations/038_ai_generation_package_review.sql"), "utf8").replace(/\r/g, "");
    expect(sql).toContain([
      "create function public.review_ai_generation_package(",
      "  p_job_id uuid,", "  p_actor_id uuid,", "  p_action text,", "  p_package_digest text,", "  p_grounding_sha256 text,",
      "  p_grounding_warning_count integer,", "  p_rejection_reason text,", "  p_request_id uuid", ")",
    ].join("\n"));
    for (const code of AI_PACKAGE_REVIEW_DATABASE_CODES) expect(sql).toContain(`raise exception '${code}'`);
    const raised = [...sql.matchAll(/raise exception '([a-z_]+)'/g)].map((match) => match[1]).filter((code) => !code.startsWith("migration_038"));
    expect([...new Set(raised)].sort()).toEqual([...AI_PACKAGE_REVIEW_DATABASE_CODES].sort());
  });

  it("5 + 6. accepts an active super_admin, still scoped to the company of their own profile", async () => {
    await approve({ reviewer: { ...ADMIN, role: "super_admin" } });
    expect(mockState.db!.rpcCalls).toHaveLength(1);
    installDb();
    await refusedWith(approve({ reviewer: { ...ADMIN, role: "super_admin" }, jobId: JOB_B, packageDigest: digestOf(seed().generated_content, JOB_B) }), "not_found");
    expectNoRpc();
  });

  it("7. an inactive reviewer is refused: RLS shows nothing, and the database's own forbidden is mapped", async () => {
    installDb(seed(), { rlsCompanyId: null });
    await refusedWith(approve(), "not_found");
    expectNoRpc();
    installDb();
    mockState.rpc = () => dbError("forbidden");
    await refusedWith(approve(), "forbidden");
  });

  it("8. an employee (or any non-admin) role is refused before any read", async () => {
    for (const role of ["employee", "", "ADMIN"]) {
      installDb();
      await refusedWith(approve({ reviewer: { ...ADMIN, role } }), "forbidden");
      await refusedWith(reject({ reviewer: { ...ADMIN, role } }), "forbidden");
      expect(mockState.db!.reads).toEqual([]);
      expectNoRpc();
    }
    await refusedWith(approve({ reviewer: { ...ADMIN, companyId: "not-a-uuid" } }), "forbidden");
  });

  it("9 + 10. another company's job and a missing job are indistinguishable not_found", async () => {
    await refusedWith(approve({ jobId: JOB_B }), "not_found");
    await refusedWith(approve({ jobId: randomUUID() }), "not_found");
    await refusedWith(approve({ jobId: "not-a-uuid" }), "not_found");
    expectNoRpc();
  });

  it("11 + 12. a missing, duplicated or unexpected content type is refused", async () => {
    const rows = contentRows();
    const variants = [
      rows.filter((row) => row.content_type !== "flashcards"),
      [...rows, { ...rows[3], id: "a1000000-0000-4000-8000-0000000c0099" }],
      [...rows, { ...rows[3], id: "a1000000-0000-4000-8000-0000000c0098", content_type: "videos" }],
    ];
    for (const content of variants) {
      installDb(seed({ content }));
      await refusedWith(approve({ packageDigest: digestOf() }), "package_invalid");
      await refusedWith(reject({ packageDigest: digestOf() }), "package_invalid");
      expectNoRpc();
    }
  });

  it("13. a mixed-status package is refused for approval and rejection and never repaired", async () => {
    const content = contentRows().map((row) => (row.content_type === "lessons" ? { ...row, status: "APPROVED" } : row));
    installDb(seed({ content }));
    await refusedWith(approve(), "package_not_reviewable");
    await refusedWith(reject(), "package_not_reviewable");
    expectNoRpc();
    expect(mockState.db!.writes).toEqual([]);
  });

  it("14. a stale package digest is refused with package_changed (no substitution)", async () => {
    await refusedWith(approve({ packageDigest: "0".repeat(64) }), "package_changed");
    await refusedWith(reject({ packageDigest: "0".repeat(64) }), "package_changed");
    expectNoRpc();
  });

  it("15-18. R9.5 blockers prevent the RPC: not grounded, confidence below the threshold, no references, an error issue", async () => {
    const blockers: Array<Partial<ContentGroundingResult>> = [
      { grounded: false },
      { confidence: 0.69 },
      { confidence: 0.05 },
      { sourceReferences: [] },
      { issues: [{ severity: "error", message: "Unsupported claim." }] },
      { issues: [{ severity: "error", message: "Unsupported claim." }, ...WARNINGS] },
    ];
    for (const grounding of blockers) {
      const content = contentRows({ grounding });
      installDb(seed({ content }));
      await refusedWith(approve({ packageDigest: digestOf(content) }), "grounding_blocked");
      // A hard blocker can never be acknowledged.
      await refusedWith(approve({ packageDigest: digestOf(content), ack: { acknowledged: true, groundingContentSha256: groundingHashOf(content), warningCount: 2 } }), "grounding_blocked");
      expectNoRpc();
    }
  });

  it("the confidence threshold is exactly the shared R9.5 constant (0.70 passes)", async () => {
    const content = contentRows({ grounding: { confidence: 0.7 } });
    installDb(seed({ content }));
    await approve({ packageDigest: digestOf(content) });
    expect(mockState.db!.rpcCalls).toHaveLength(1);
  });

  it("19-23. eligible warnings require the exact acknowledgement; no warnings refuse one", async () => {
    const content = contentRows({ grounding: { issues: WARNINGS } });
    const digest = digestOf(content);
    const hash = groundingHashOf(content);
    installDb(seed({ content }));
    await refusedWith(approve({ packageDigest: digest }), "grounding_acknowledgement_required"); // 19
    await refusedWith(approve({ packageDigest: digest, ack: { acknowledged: true, groundingContentSha256: "1".repeat(64), warningCount: 2 } }), "grounding_acknowledgement_mismatch"); // 21
    await refusedWith(approve({ packageDigest: digest, ack: { acknowledged: true, groundingContentSha256: hash, warningCount: 1 } }), "grounding_acknowledgement_mismatch"); // 22
    await refusedWith(approve({ packageDigest: digest, ack: { acknowledged: true, groundingContentSha256: hash, warningCount: 3 } }), "grounding_acknowledgement_mismatch");
    expectNoRpc();

    await approve({ packageDigest: digest, ack: { acknowledged: true, groundingContentSha256: hash, warningCount: 2 } }); // 20
    expect(mockState.db!.rpcCalls).toHaveLength(1);
    expect(mockState.db!.rpcCalls[0].args).toMatchObject({ p_grounding_sha256: hash, p_grounding_warning_count: 2 });

    installDb();
    await refusedWith(approve({ ack: { acknowledged: true, groundingContentSha256: groundingHashOf(contentRows()), warningCount: 1 } }), "grounding_acknowledgement_unexpected"); // 23
    expectNoRpc();
  });

  it("a boolean-only, partial or malformed acknowledgement is refused as invalid", async () => {
    const hash = "a".repeat(64);
    for (const ack of [
      { acknowledged: true },
      { acknowledged: false, groundingContentSha256: hash, warningCount: 2 },
      { acknowledged: "true", groundingContentSha256: hash, warningCount: 2 },
      { acknowledged: true, groundingContentSha256: hash.toUpperCase(), warningCount: 2 },
      { acknowledged: true, groundingContentSha256: hash, warningCount: 0 },
      { acknowledged: true, groundingContentSha256: hash, warningCount: 1.5 },
      { acknowledged: true, groundingContentSha256: hash, warningCount: "2" },
      { acknowledged: true, groundingContentSha256: hash, warningCount: 2, groundingEligible: true },
      true,
      [hash, 2],
    ]) {
      expect(() => parseApprovePackageBody({ requestId: randomUUID(), packageDigest: hash, groundingAcknowledgement: ack })).toThrow(AiPackageReviewError);
      await refusedWith(approve({ ack: ack as never }), "invalid_grounding_acknowledgement");
    }
    expectNoRpc();
  });

  it("24. a changed or unavailable source prevents approval", async () => {
    const cases: Array<[Row | null, AiPackageReviewErrorCode]> = [
      [{ ...readyV2Source(CHANGED_TEXT) }, "source_pin_mismatch"],
      [{ processing_status: "failed" }, "source_not_ready"],
      [null, "source_unavailable"],
    ];
    for (const [document, code] of cases) {
      installDb(seed({ document }));
      await refusedWith(approve(), code);
      expectNoRpc();
    }
  });

  it("25 + 26 + 27. archived and missing policies prevent approval; draft and active permit it", async () => {
    installDb(seed({ policy: { status: "archived" } }));
    await refusedWith(approve(), "policy_not_approvable");
    installDb(seed({ policy: null }));
    await refusedWith(approve(), "policy_unavailable");
    expectNoRpc();
    for (const status of ["draft", "active"]) {
      installDb(seed({ policy: { status } }));
      await approve();
      expect(mockState.db!.rpcCalls).toHaveLength(1);
    }
  });

  it("invalid provenance prevents approval", async () => {
    const content = contentRows({ pinText: CHANGED_TEXT });
    installDb(seed({ content }));
    await refusedWith(approve({ packageDigest: digestOf(content) }), "provenance_mismatch");
    installDb(seed({ job: { source_text_sha256: null, source_extraction_version: null } }));
    await refusedWith(approve(), "source_pin_missing");
    expectNoRpc();
  });

  it("a job that is not READY_FOR_REVIEW (generating, failed) is refused", async () => {
    for (const status of ["GENERATING", "FAILED"]) {
      installDb(seed({ job: { status } }));
      await refusedWith(approve(), "package_not_reviewable");
      await refusedWith(reject(), "package_not_reviewable");
    }
    expectNoRpc();
  });
});

describe("rejection", () => {
  it("2. rejects a valid package with the trimmed reason and no acknowledgement", async () => {
    const requestId = randomUUID();
    const outcome = await reject({ requestId, reason: `  ${REASON}\n` });
    expect(outcome).toMatchObject({ decision: "rejected", status: "REJECTED", jobStatus: "REJECTED", replayed: false });
    expect(mockState.db!.rpcCalls[0].args).toEqual({
      p_job_id: JOB_A, p_actor_id: ADMIN_A, p_action: "reject", p_package_digest: digestOf(),
      p_grounding_sha256: null, p_grounding_warning_count: null, p_rejection_reason: REASON, p_request_id: requestId,
    });
  });

  it("28 + 29 + 30. source-changed, grounding-blocked, invalid-provenance and archived-policy packages can be rejected", async () => {
    const blocked = contentRows({ grounding: { grounded: false, confidence: 0.1, sourceReferences: [] } });
    const badProvenance = contentRows({ pinText: CHANGED_TEXT });
    const cases: Array<Parameters<typeof seed>[0]> = [
      { document: { ...readyV2Source(CHANGED_TEXT) } },
      { document: { processing_status: "failed" } },
      { document: null },
      { content: blocked },
      { content: badProvenance },
      { policy: { status: "archived" } },
      { job: { source_text_sha256: null, source_extraction_version: null } },
    ];
    for (const patch of cases) {
      const data = seed(patch);
      installDb(data);
      await reject({ packageDigest: digestOf(data.generated_content) });
      expect(mockState.db!.rpcCalls).toHaveLength(1);
    }
  });

  it("rejection still refuses row policy or source-document mismatches and a missing policy (the database refuses them too)", async () => {
    const otherPolicy = contentRows().map((row) => (row.content_type === "lessons" ? { ...row, policy_id: POLICY_B } : row));
    const otherDocument = contentRows().map((row) => (row.content_type === "scenarios" ? { ...row, source_document_id: DOC_B } : row));
    for (const content of [otherPolicy, otherDocument]) {
      installDb(seed({ content }));
      await refusedWith(reject({ packageDigest: digestOf(content) }), "package_invalid");
    }
    installDb(seed({ policy: null }));
    await refusedWith(reject(), "policy_unavailable");
    expectNoRpc();
  });

  it("31 + 32. reasons outside 10-2000 characters after trimming are refused", async () => {
    for (const reason of ["too short", "   123456789   ", " ".repeat(30), "x".repeat(2001), `  ${"x".repeat(2001)} `, "x".repeat(10_001), "", "abc\u0000defghijkl"]) {
      await refusedWith(reject({ reason }), "invalid_rejection_reason");
    }
    expectNoRpc();
    await reject({ reason: "0123456789" });
    await reject({ reason: `\t${"x".repeat(2000)}\n` });
    expect(mockState.db!.rpcCalls).toHaveLength(2);
    expect(mockState.db!.rpcCalls[1].args.p_rejection_reason).toBe("x".repeat(2000));
    // Characters are code points (char_length), not UTF-16 units.
    const emoji = String.fromCodePoint(0x1f600);
    expect(normaliseRejectionReason(emoji.repeat(10))).toBe(emoji.repeat(10));
    expect(normaliseRejectionReason(emoji.repeat(2001))).toBeNull();
  });

  it("33. rejection-reason trimming agrees with the database expression (real PostgreSQL regex, in-process PGlite)", () => {
    const sql = readFileSync(path.join(process.cwd(), "supabase/migrations/038_ai_generation_package_review.sql"), "utf8");
    const expression = "pg_catalog.regexp_replace(p_rejection_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g')";
    expect(sql).toContain(expression);

    const codePoints = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x180e, 0x2000, 0x2007, 0x200a, 0x200b,
      0x200c, 0x200d, 0x2028, 0x2029, 0x202f, 0x205f, 0x2060, 0x3000, 0xfeff];
    const body = "Reason text that is long enough";
    const samples: string[] = [];
    for (const cp of codePoints) {
      const c = String.fromCodePoint(cp);
      samples.push(`${c}${body}`, `${body}${c}`, `${c}${c}${body}${c}`, `${body.slice(0, 6)}${c}${body.slice(6)}`, `${c} ${body} ${c}`, ` ${c}${body}`);
    }
    samples.push(`   ${body}\t\n`, body, `${" ".repeat(5)}123456789${" ".repeat(5)}`);

    const script = `
      import { pathToFileURL } from "node:url";
      const { PGlite } = await import(pathToFileURL(process.argv[1] + "/node_modules/@electric-sql/pglite/dist/index.js").href);
      const db = new PGlite();
      const samples = JSON.parse(process.argv[2]);
      const out = [];
      for (const s of samples) {
        const r = (await db.query("SELECT regexp_replace($1, '^[[:space:]]+|[[:space:]]+$', '', 'g') AS t", [s])).rows[0];
        out.push(r.t);
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, process.cwd(), JSON.stringify(samples)], { encoding: "utf8", timeout: 120_000 });
    expect(result.status).toBe(0);
    const sqlTrimmed: string[] = JSON.parse(result.stdout);

    let accepted = 0;
    samples.forEach((sample, index) => {
      const app = normaliseRejectionReason(sample);
      const database = sqlTrimmed[index];
      const databaseAccepts = Array.from(database).length >= 10 && Array.from(database).length <= 2000;
      if (app !== null) {
        accepted += 1;
        // Whatever the application accepts, the database stores identically and accepts too.
        expect(app).toBe(database);
        expect(databaseAccepts).toBe(true);
      }
    });
    expect(accepted).toBeGreaterThan(codePoints.length); // interior characters and ASCII edges are accepted
    // Edges where the two definitions differ are refused, not guessed.
    for (const cp of [0x85, 0xa0, 0x1680, 0x2007, 0x202f, 0xfeff, 0x200b, 0x180e]) {
      expect(normaliseRejectionReason(`${String.fromCodePoint(cp)}${body}`)).toBeNull();
      expect(normaliseRejectionReason(`${body}${String.fromCodePoint(cp)}`)).toBeNull();
    }
  }, 150_000);

  it("rejection refuses an acknowledgement and approval refuses a reason (body contract)", () => {
    const base = { requestId: randomUUID(), packageDigest: "1".repeat(64) };
    expect(() => parseRejectPackageBody({ ...base, reason: REASON, groundingAcknowledgement: null })).toThrow(expect.objectContaining({ code: "grounding_acknowledgement_not_allowed" }));
    expect(() => parseApprovePackageBody({ ...base, reason: REASON })).toThrow(expect.objectContaining({ code: "rejection_reason_not_allowed" }));
    expect(() => parseRejectPackageBody({ ...base })).toThrow(expect.objectContaining({ code: "invalid_rejection_reason" }));
    for (const extra of ["companyId", "actorId", "action", "groundingEligible", "status"]) {
      expect(() => parseApprovePackageBody({ ...base, [extra]: COMPANY_A })).toThrow(expect.objectContaining({ code: "invalid_request" }));
      expect(() => parseRejectPackageBody({ ...base, reason: REASON, [extra]: COMPANY_A })).toThrow(expect.objectContaining({ code: "invalid_request" }));
    }
    for (const body of [null, [], "x", 1]) {
      expect(() => parseApprovePackageBody(body)).toThrow(expect.objectContaining({ code: "invalid_request" }));
    }
    expect(parseApprovePackageBody({ ...base, groundingAcknowledgement: null }).groundingAcknowledgement).toBeNull();
  });
});

describe("request id and retries", () => {
  it("34 + 35. a missing or invalid request id is refused before any read", async () => {
    for (const requestId of [undefined, null, "", "not-a-uuid", "1234", 42]) {
      installDb();
      await refusedWith(approve({ requestId: requestId as never }), "invalid_request");
      await refusedWith(reject({ requestId: requestId as never }), "invalid_request");
      expect(mockState.db!.reads).toEqual([]);
    }
    expectNoRpc();
  });

  it("36. the client's request id is passed unchanged (canonical lowercase), never replaced", async () => {
    const requestId = randomUUID();
    await approve({ requestId: requestId.toUpperCase() });
    installDb();
    mockState.rpc = (args) => committed(args, true);
    const replay = await approve({ requestId });
    expect(replay.replayed).toBe(true);
    expect(replay.requestId).toBe(requestId);
    expect(mockState.db!.rpcCalls[0].args.p_request_id).toBe(requestId);
    const source = readFileSync(path.join(process.cwd(), "services/ai/ai-package-review.service.ts"), "utf8");
    expect(source).not.toMatch(/randomUUID|crypto\.getRandomValues|uuidv4/);
  });

  it("a retry after the decision committed reaches the database replay even though the package is now decided", async () => {
    const decided = contentRows({ status: "APPROVED" });
    const data = seed({ content: decided, job: { status: "APPROVED" } });
    installDb(data);
    const requestId = randomUUID();
    mockState.rpc = (args) => committed(args, true);
    const outcome = await approve({ requestId, packageDigest: digestOf(decided) });
    expect(outcome.replayed).toBe(true);
    expect(mockState.db!.rpcCalls).toHaveLength(1);
    // A different decision on a decided package is refused by the database, not decided again.
    installDb(data);
    mockState.rpc = () => dbError("package_not_reviewable");
    await refusedWith(reject({ packageDigest: digestOf(decided) }), "package_not_reviewable");
    installDb(data);
    mockState.rpc = () => dbError("request_id_conflict");
    await refusedWith(approve({ requestId, packageDigest: digestOf(decided) }), "request_id_conflict");
  });

  it("37 + 38. every database code maps to a fixed application error and HTTP status; nothing from the database leaks", async () => {
    for (const code of AI_PACKAGE_REVIEW_DATABASE_CODES) {
      installDb();
      mockState.rpc = () => dbError(code);
      const error = await refusedWith(approve(), code);
      const response = aiPackageReviewErrorResponseBody(error);
      expect(response.status).toBe(AI_PACKAGE_REVIEW_HTTP_STATUS[code]);
      expect(response.body.outcome).toBe(code);
      expect(JSON.stringify(response)).not.toMatch(/secret detail|P0001/);
      expect(error.cause).toBeUndefined();
    }
    expect(AI_PACKAGE_REVIEW_HTTP_STATUS.request_id_conflict).toBe(409);
    expect(AI_PACKAGE_REVIEW_HTTP_STATUS.not_found).toBe(404);
    expect(AI_PACKAGE_REVIEW_HTTP_STATUS.package_changed).toBe(409);
  });

  it("39. unexpected database errors are masked; transient ones are retryable with the same request id", async () => {
    const requestId = randomUUID();
    mockState.rpc = () => dbError("duplicate key value violates unique constraint \"secret_index\" DETAIL: Key (metadata)=(...)", "23505");
    await refusedWith(approve({ requestId }), "package_review_failed");
    mockState.rpc = () => dbError("legacy_review_disabled");
    await refusedWith(approve({ requestId }), "package_review_failed");
    mockState.rpc = () => dbError("Could not find the function public.review_ai_generation_package", "PGRST202");
    await refusedWith(approve({ requestId }), "package_review_failed");
    for (const sqlState of ["40001", "40P01", "57014"]) {
      mockState.rpc = () => dbError("could not serialize access", sqlState);
      const error = await refusedWith(approve({ requestId }), "review_retry");
      expect(aiPackageReviewErrorResponseBody(error)).toEqual({
        status: 503,
        body: { success: false, outcome: "review_retry", error: error.message, requestId, retryWithSameRequestId: true },
      });
    }
    const reports = JSON.stringify((reportServerError as jest.Mock).mock.calls);
    expect(reports).not.toMatch(/secret_index|DETAIL|Could not find/);
  });

  it("40. an ambiguous failure (thrown, no database code, malformed answer) is state_unknown with the original request id; no second call", async () => {
    const requestId = randomUUID();
    const answers: RpcAnswer[] = [
      () => { throw new Error("fetch failed: ECONNRESET db.internal:5432"); },
      () => ({ data: null, error: { code: "", message: "TypeError: fetch failed" } }),
      () => ({ data: null, error: { message: "upstream timeout" } }),
      () => ({ data: { status: "APPROVED" }, error: null }),
      (args) => ({ data: { ...committed(args).data as Row, packageDigest: "f".repeat(64) }, error: null }),
      (args) => ({ data: { ...committed(args).data as Row, decision: "rejected", status: "REJECTED" }, error: null }),
      () => ({ data: null, error: null }),
    ];
    for (const answer of answers) {
      installDb();
      mockState.rpc = answer;
      const error = await refusedWith(approve({ requestId }), "state_unknown");
      expect(error.requestId).toBe(requestId);
      expect(mockState.db!.rpcCalls).toHaveLength(1);
      expect(mockState.db!.rpcCalls[0].args.p_request_id).toBe(requestId);
      const body = aiPackageReviewErrorResponseBody(error);
      expect(body.status).toBe(503);
      expect(body.body).toMatchObject({ requestId, retryWithSameRequestId: true });
      expect(JSON.stringify(body)).not.toMatch(/ECONNRESET|fetch failed|upstream/);
    }
  });

  it("a package read failure is lookup_failed and never reaches the RPC", async () => {
    for (const table of ["ai_generation_jobs", "generated_content", "policy_documents"]) {
      installDb(seed(), { readFault: table });
      await refusedWith(approve(), "lookup_failed");
      expectNoRpc();
    }
  });
});

describe("safety", () => {
  it("41 + 42. no table is written, no other RPC is called and no AI provider is used", async () => {
    await approve();
    installDb();
    await reject();
    expect(mockState.db!.writes).toEqual([]);
    expect(getAIProvider).not.toHaveBeenCalled();
    const source = readFileSync(path.join(process.cwd(), "services/ai/ai-package-review.service.ts"), "utf8");
    expect(source).not.toMatch(/\.(insert|update|upsert|delete)\(/);
    expect(source).not.toMatch(/review_generated_content\b|ai_generation_package_digest\(|openai|getAIProvider/i);
    expect([...source.matchAll(/\.rpc\(/g)]).toHaveLength(1);
  });

  it("43. results, errors and reports never contain source text, pin hashes, storage paths, content or audit ids", async () => {
    const outcome = await approve();
    const content = contentRows({ grounding: { issues: WARNINGS } });
    installDb(seed({ content }));
    const refused = await refusedWith(approve({ packageDigest: digestOf(content) }), "grounding_acknowledgement_required");
    installDb(seed({ document: { ...readyV2Source(CHANGED_TEXT) } }));
    const changed = await refusedWith(approve(), "source_pin_mismatch");
    const everything = JSON.stringify([outcome, aiPackageReviewErrorResponseBody(refused), aiPackageReviewErrorResponseBody(changed),
      (reportServerError as jest.Mock).mock.calls]);
    for (const secret of [PIN_HASH, sourcePinFor(CHANGED_TEXT).source_text_sha256, "FULL-SOURCE-TEXT-MARKER", "LESSON-BODY-MARKER", STORAGE_PATH_A,
      "e1000000-0000-4000-8000-0000000000e1", "a1000000-0000-4000-8000-0000000c0001", "auditLogId", "extracted_text"]) {
      expect(everything).not.toContain(secret);
    }
    expect(Object.keys(outcome).sort()).toEqual(["decision", "jobId", "jobStatus", "packageDigest", "replayed", "requestId", "status"]);
  });

  it("package types are the nine canonical types in R10.2-1 order", () => {
    expect([...PACKAGE_CONTENT_TYPES]).toEqual(["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"]);
  });
});
