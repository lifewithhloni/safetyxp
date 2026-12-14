import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";

/**
 * Phase 8 Stage R10.1B: the package read service. The real service and the real R10.1A evaluator
 * (with its real provenance, readiness and R9.5 grounding helpers) run against an in-memory fake of
 * the two Supabase clients. The fake models what matters here:
 *   - RLS: the user client sees only the session company's rows (none for a deactivated user);
 *   - migration 015's column grant: the user client cannot select the job pin columns;
 *   - column projection, so a column that is not selected never reaches the service;
 *   - tripwires: any insert, update, upsert, delete or RPC is recorded and throws.
 */

type Row = Record<string, unknown>;
type ClientKind = "user" | "admin";
type Call = { client: ClientKind; table: string; op: string; columns: string | null; filters: Array<[string, unknown]>; seq: number };
type Fault = { client?: ClientKind; table: string; kind: "error" | "throw" };
type QueryResult = { data: unknown; error: unknown };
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

const RAW_DB_ERROR = 'canceling statement due to statement timeout on relation "generated_content" (extracted_text)';
const USER_JOB_COLUMNS = new Set([
  "id", "company_id", "policy_id", "policy_document_id", "campaign_id", "created_by", "status", "last_message", "attempt_count", "created_at", "updated_at",
]);

/** rlsCompanyId: the session's company; null = sees nothing (deactivated); "*" = RLS bypassed (fault model). */
function createFakeDb(seed: Record<string, Row[]>, options: { rlsCompanyId: string | null; faults?: Fault[] }) {
  const tables = structuredClone(seed);
  const calls: Call[] = [];
  const writes: string[] = [];
  let seq = 0;

  function run(call: Call, single: boolean): QueryResult {
    const fault = options.faults?.find((f) => f.table === call.table && (!f.client || f.client === call.client));
    if (fault?.kind === "throw") throw new Error("fetch failed: connect ECONNREFUSED db.internal:5432");
    if (fault?.kind === "error") return { data: null, error: { code: "57014", message: RAW_DB_ERROR } };
    const columns = (call.columns ?? "*").split(",").map((column) => column.trim());
    if (call.client === "user" && call.table === "ai_generation_jobs" && columns.some((column) => !USER_JOB_COLUMNS.has(column))) {
      return { data: null, error: { code: "42501", message: "permission denied for table ai_generation_jobs" } };
    }
    let rows = tables[call.table] ?? [];
    if (call.client === "user" && options.rlsCompanyId !== "*") {
      rows = rows.filter((row) => options.rlsCompanyId !== null && row.company_id === options.rlsCompanyId);
    }
    rows = rows.filter((row) => call.filters.every(([column, value]) => row[column] === value));
    const projected = rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
    if (!single) return { data: projected, error: null };
    if (projected.length > 1) return { data: null, error: { code: "PGRST116", message: "multiple rows returned" } };
    return { data: projected[0] ?? null, error: null };
  }

  function client(kind: ClientKind) {
    return {
      from(table: string): FakeBuilder {
        const call: Call = { client: kind, table, op: "none", columns: null, filters: [], seq: ++seq };
        calls.push(call);
        const write = (op: string) => (): never => {
          writes.push(`${kind}:${op}:${table}`);
          throw new Error("write attempted");
        };
        const builder: FakeBuilder = {
          select(columns) { call.op = "select"; call.columns = columns; return builder; },
          eq(column, value) { call.filters.push([column, value]); return builder; },
          maybeSingle: async () => run(call, true),
          then: (resolve, reject) => Promise.resolve().then(() => run(call, false)).then(resolve, reject),
          insert: write("insert"),
          update: write("update"),
          upsert: write("upsert"),
          delete: write("delete"),
        };
        return builder;
      },
      rpc(name: string): never {
        writes.push(`${kind}:rpc:${name}`);
        throw new Error("rpc attempted");
      },
    };
  }

  return { client, calls, writes, tables };
}

type FakeDb = ReturnType<typeof createFakeDb>;
const mockState: { db: FakeDb | null } = { db: null };

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("user")),
  getCurrentProfile: jest.fn(),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => mockState.db!.client("admin").from(table),
    rpc: (name: string) => mockState.db!.client("admin").rpc(name),
  },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import { buildGeneratedContentEntries } from "@/services/ai/ai-job.service";
import type { AiGeneratedPayload, ContentGroundingResult } from "@/services/ai/ai-schemas";
import { GROUNDING_CONFIDENCE_THRESHOLD } from "@/services/ai/content-validation.service";
import { provenanceFromJobPin } from "@/services/ai/generated-content-provenance";
import { evaluateGroundingDecision, groundingDecisionSummary } from "@/services/ai/grounding-decision";
import * as eligibility from "@/services/ai/package-review-eligibility";
import { PACKAGE_CONTENT_TYPES } from "@/services/ai/package-review-eligibility";
import { readyV2Source, sourcePinFor } from "@/test/fixtures/generation-source";
import {
  AiPackageReadError,
  computePackageDigest,
  normaliseUuid,
  GROUNDING_NOTICE,
  JOB_PIN_COLUMNS,
  readAiPackage,
  type AiPackageReadErrorStage,
  type AiPackageView,
} from "./ai-package-read.service";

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
const STORAGE_PATH_A = `${COMPANY_A}/policies/${POLICY_A}/documents/${DOC_A}/warehouse-handbook.pdf`;
const WORKER_TOKEN = "a1000000-0000-4000-8000-00000000ffff";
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
const PIN = provenanceFromJobPin(sourcePinFor(SOURCE_TEXT))!;
const B_TEXT = "Company B confidential procedure. COMPANY-B-MARKER applies to all staff at every site.";

const reference = (doc = DOC_A) => ({
  sourceDocumentId: doc,
  sourceSection: "1. Purpose and Scope",
  sourcePage: 1,
  sourceExcerpt: "This policy applies to every employee working on the warehouse floor.",
  sourceReference: "Policy - 1. Purpose and Scope",
});

function payload(grounding: Partial<ContentGroundingResult> = {}, doc = DOC_A, marker = "LESSON-BODY-A"): AiGeneratedPayload {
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
      id: "lesson-1", title: "Hazard reporting", description: "How to report hazards.", content: `${marker} Report hazards.`,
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
  grounding?: Partial<ContentGroundingResult>; pinText?: string; marker?: string;
} = {}): Row[] {
  const pin = provenanceFromJobPin(sourcePinFor(options.pinText ?? SOURCE_TEXT))!;
  return buildGeneratedContentEntries(payload(options.grounding, options.docId ?? DOC_A, options.marker), pin).map((entry, index) => {
    const content = { ...entry.content, generated_at: GENERATED_AT };
    return {
      id: `${options.idPrefix ?? "a1000000-0000-4000-8000-0000000c000"}${index + 1}`,
      job_id: options.jobId ?? JOB_A,
      company_id: options.companyId ?? COMPANY_A,
      policy_id: options.policyId ?? POLICY_A,
      campaign_id: null,
      source_document_id: options.docId ?? DOC_A,
      content_type: entry.content_type,
      status: "UNDER_REVIEW",
      content,
      content_sha256: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
      created_by: "a1000000-0000-4000-8000-0000000000c1",
      created_at: CREATED_AT,
      updated_at: CREATED_AT,
    };
  });
}

function jobRow(patch: Row = {}): Row {
  return {
    id: JOB_A, company_id: COMPANY_A, policy_id: POLICY_A, policy_document_id: DOC_A, campaign_id: null,
    created_by: "a1000000-0000-4000-8000-0000000000c1", status: "READY_FOR_REVIEW", last_message: "Ready for review.",
    attempt_count: 1, created_at: "2026-11-16T07:59:00.000Z", updated_at: CREATED_AT,
    worker_token: WORKER_TOKEN, lease_expires_at: null, closed_reason: null, generation_requested_at: "2026-11-16T07:59:00.000Z",
    ...sourcePinFor(SOURCE_TEXT),
    ...patch,
  };
}

function documentRow(patch: Row = {}, text = SOURCE_TEXT): Row {
  return {
    id: DOC_A, company_id: COMPANY_A, policy_id: POLICY_A, file_name: "warehouse-handbook.pdf", file_type: "application/pdf",
    file_size: 48213, page_count: 4, storage_path: STORAGE_PATH_A, created_at: "2026-11-16T07:00:00.000Z", processing_started_at: null,
    ...readyV2Source(text),
    ...patch,
  };
}

function seed(patch: { job?: Row; content?: Row[]; extraContent?: Row[]; document?: Row | null; policy?: Row | null } = {}): Record<string, Row[]> {
  return {
    ai_generation_jobs: [
      jobRow(patch.job),
      { ...jobRow({ id: JOB_B, company_id: COMPANY_B, policy_id: POLICY_B, policy_document_id: DOC_B }), ...sourcePinFor(B_TEXT) },
    ],
    generated_content: [
      ...(patch.content ?? contentRows()),
      ...(patch.extraContent ?? []),
      ...contentRows({ jobId: JOB_B, companyId: COMPANY_B, policyId: POLICY_B, docId: DOC_B, idPrefix: "b2000000-0000-4000-8000-0000000c000", pinText: B_TEXT, marker: "COMPANY-B-MARKER" }),
    ],
    policies: [
      ...(patch.policy === null ? [] : [{ id: POLICY_A, company_id: COMPANY_A, title: "Warehouse Safety Policy", description: "Internal", status: "active", ...patch.policy }]),
      { id: POLICY_B, company_id: COMPANY_B, title: "Company B Policy", description: null, status: "active" },
    ],
    policy_documents: [
      ...(patch.document === null ? [] : [documentRow(patch.document ?? {})]),
      { ...documentRow({ id: DOC_B, company_id: COMPANY_B, policy_id: POLICY_B, storage_path: "b/secret.pdf" }, B_TEXT) },
    ],
  };
}

function useDb(data: Record<string, Row[]>, options: { rlsCompanyId?: string | null; faults?: Fault[] } = {}) {
  mockState.db = createFakeDb(data, { rlsCompanyId: options.rlsCompanyId === undefined ? COMPANY_A : options.rlsCompanyId, faults: options.faults });
  return mockState.db;
}

async function readFound(jobId = JOB_A, companyId = COMPANY_A): Promise<AiPackageView> {
  const result = await readAiPackage({ jobId, verifiedCompanyId: companyId });
  if (result.kind !== "found") throw new Error(`expected a package, got ${result.kind}`);
  return result.view;
}

function present(view: AiPackageView, type: (typeof PACKAGE_CONTENT_TYPES)[number]) {
  const entry = view.content?.[type];
  if (!entry || entry.state !== "present") throw new Error(`expected ${type} to be present`);
  return entry;
}

beforeEach(() => {
  mockState.db = null;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("read order and the privileged pin read (K1)", () => {
  it("1. reads the job through the RLS session with the job id and the verified company id", async () => {
    const db = useDb(seed());
    await readFound();
    const jobRead = db.calls.find((call) => call.client === "user" && call.table === "ai_generation_jobs")!;
    expect(jobRead.filters).toEqual([["id", JOB_A], ["company_id", COMPANY_A]]);
    expect(jobRead.columns).not.toMatch(/source_text_sha256|source_extraction_version|worker_token/);
  });

  it("2. the RLS job read happens before the privileged pin read", async () => {
    const db = useDb(seed());
    await readFound();
    const jobRead = db.calls.find((call) => call.client === "user" && call.table === "ai_generation_jobs")!;
    const pinRead = db.calls.find((call) => call.client === "admin")!;
    expect(jobRead.seq).toBe(1);
    expect(pinRead.seq).toBeGreaterThan(jobRead.seq);
  });

  it("3 + 4. the pin read is the only service-role read: both filters, exactly the two pin columns", async () => {
    const db = useDb(seed());
    await readFound();
    const adminCalls = db.calls.filter((call) => call.client === "admin");
    expect(adminCalls).toHaveLength(1);
    expect(adminCalls[0]).toMatchObject({ table: "ai_generation_jobs", op: "select", columns: "source_text_sha256, source_extraction_version" });
    expect(adminCalls[0].filters).toEqual([["id", JOB_A], ["company_id", COMPANY_A]]);
    expect(JOB_PIN_COLUMNS).toBe("source_text_sha256, source_extraction_version");
  });

  it("5. content, policy and document are read through the RLS session only", async () => {
    const db = useDb(seed());
    await readFound();
    for (const table of ["generated_content", "policies", "policy_documents"]) {
      expect(db.calls.filter((call) => call.table === table).map((call) => call.client)).toEqual(["user"]);
    }
    expect(db.calls).toHaveLength(5);
  });

  it("6. a missing job is not_found and nothing else is read (no service-role probe)", async () => {
    const db = useDb(seed());
    const result = await readAiPackage({ jobId: "a1000000-0000-4000-8000-00000000dead", verifiedCompanyId: COMPANY_A });
    expect(result).toEqual({ kind: "not_found" });
    expect(db.calls).toHaveLength(1);
    expect(db.calls.some((call) => call.client === "admin")).toBe(false);
  });

  it("6b. a malformed job id or company id is not_found without any read", async () => {
    const db = useDb(seed());
    expect(await readAiPackage({ jobId: "not-a-uuid", verifiedCompanyId: COMPANY_A })).toEqual({ kind: "not_found" });
    expect(await readAiPackage({ jobId: JOB_A, verifiedCompanyId: "" })).toEqual({ kind: "not_found" });
    expect(db.calls).toHaveLength(0);
  });

  it("6c. a deactivated administrator (RLS hides every row) gets not_found with no privileged read", async () => {
    const db = useDb(seed(), { rlsCompanyId: null });
    expect(await readAiPackage({ jobId: JOB_A, verifiedCompanyId: COMPANY_A })).toEqual({ kind: "not_found" });
    expect(db.calls.some((call) => call.client === "admin")).toBe(false);
  });

  it("22. another company's job is not_found, by RLS and by the company filter, with no privileged read", async () => {
    const db = useDb(seed());
    expect(await readAiPackage({ jobId: JOB_B, verifiedCompanyId: COMPANY_A })).toEqual({ kind: "not_found" });
    expect(db.calls.some((call) => call.client === "admin")).toBe(false);

    // Even a mis-scoped session (RLS showing company B) cannot return B's job for company A.
    const leaky = useDb(seed(), { rlsCompanyId: COMPANY_B });
    expect(await readAiPackage({ jobId: JOB_B, verifiedCompanyId: COMPANY_A })).toEqual({ kind: "not_found" });
    expect(leaky.calls.some((call) => call.client === "admin")).toBe(false);
  });

  it("the user session can never read the pin: the fake enforces migration 015's column grant", async () => {
    const db = useDb(seed());
    const userClient = db.client("user");
    const denied = await userClient.from("ai_generation_jobs").select("id, source_text_sha256").eq("id", JOB_A).maybeSingle();
    expect(denied.error).toMatchObject({ code: "42501" });
  });
});

describe("package assembly", () => {
  it("7. assembles all nine content types with metadata, provenance and audience", async () => {
    useDb(seed());
    const view = await readFound();
    expect(Object.keys(view.content!)).toEqual([...PACKAGE_CONTENT_TYPES]);
    for (const type of PACKAGE_CONTENT_TYPES) {
      const entry = present(view, type);
      expect(entry).toMatchObject({
        contentType: type, status: "UNDER_REVIEW", createdAt: CREATED_AT, envelopeVersion: 1, generatedAt: GENERATED_AT,
        promptVersion: "1.11", provenance: "matches_pin", reviewable: true, audience: eligibility.PACKAGE_CONTENT_AUDIENCE[type],
      });
      expect(entry.contentSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.data).not.toBeNull();
    }
    expect((present(view, "lessons").data as Row[])[0]).toMatchObject({ id: "lesson-1" });
    expect(view.package).toEqual({
      jobId: JOB_A, jobStatus: "READY_FOR_REVIEW", attemptCount: 1, createdAt: "2026-11-16T07:59:00.000Z", updatedAt: CREATED_AT,
      state: "generated", promptVersion: "1.11",
      policy: { id: POLICY_A, title: "Warehouse Safety Policy", status: "active" },
      sourceDocument: {
        id: DOC_A, fileName: "warehouse-handbook.pdf", fileType: "application/pdf", fileSize: 48213, pageCount: 4,
        processingStatus: "ready", extractionVersion: 2,
      },
    });
    expect(view.eligibility).toEqual({ classification: "READY_FOR_REVIEW", eligible: true, reasons: [], approvalAvailable: false });
    expect(view.completeness).toEqual({ complete: true, missingTypes: [], duplicateTypes: [], unexpectedTypes: [], excludedRowCount: 0 });
    expect(view.source).toEqual({ status: "unchanged", code: null });
  });

  it("8 + 9. existing row statuses are preserved and a mixed-status package is NOT_REVIEWABLE (K2) yet still inspectable", async () => {
    const rows = contentRows().map((row) => (row.content_type === "quiz_questions" ? { ...row, status: "APPROVED" } : row));
    const db = useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.eligibility.classification).toBe("NOT_REVIEWABLE");
    expect(view.eligibility.reasons).toEqual(["ROW_NOT_UNDER_REVIEW"]);
    expect(present(view, "quiz_questions")).toMatchObject({ status: "APPROVED", reviewable: false });
    expect(present(view, "lessons")).toMatchObject({ status: "UNDER_REVIEW", reviewable: false });
    expect(present(view, "lessons").data).not.toBeNull();
    expect(db.tables.generated_content.find((row) => row.content_type === "quiz_questions" && row.company_id === COMPANY_A)?.status).toBe("APPROVED");
  });

  it("10. a missing type is reported and shown as missing", async () => {
    useDb(seed({ content: contentRows().filter((row) => row.content_type !== "scenarios") }));
    const view = await readFound();
    expect(view.eligibility.classification).toBe("INCOMPLETE");
    expect(view.completeness).toMatchObject({ complete: false, missingTypes: ["scenarios"] });
    expect(view.content!.scenarios).toEqual({ state: "missing", contentType: "scenarios", audience: "employee" });
  });

  it("11. duplicate types are not arbitrarily selected: their content is withheld", async () => {
    const rows = contentRows();
    const lessons = rows.find((row) => row.content_type === "lessons")!;
    useDb(seed({ content: [...rows, { ...lessons, id: "a1000000-0000-4000-8000-0000000c0099" }] }));
    const view = await readFound();
    expect(view.eligibility.classification).toBe("INCOMPLETE");
    expect(view.completeness.duplicateTypes).toEqual(["lessons"]);
    const entry = view.content!.lessons;
    expect(entry.state).toBe("ambiguous");
    expect(entry).not.toHaveProperty("data");
    if (entry.state === "ambiguous") expect(entry.copies.map((copy) => copy.contentId).sort()).toEqual([lessons.id, "a1000000-0000-4000-8000-0000000c0099"].sort());
    expect(JSON.stringify(view.content!.lessons)).not.toContain("LESSON-BODY-A");
  });

  it("12. regenerated orphan copies (job_id NULL, copied provenance) are never part of the package", async () => {
    const rows = contentRows();
    const lessons = rows.find((row) => row.content_type === "lessons")!;
    const orphan = {
      ...lessons, id: "a1000000-0000-4000-8000-0000000c0098", job_id: null,
      content: { ...(lessons.content as Row), version: 2, regenerated_from: lessons.id, data: [{ id: "ORPHAN-COPY" }] },
    };
    const db = useDb(seed({ extraContent: [orphan] }));
    const view = await readFound();
    const contentRead = db.calls.find((call) => call.table === "generated_content")!;
    expect(contentRead.filters).toEqual([["job_id", JOB_A], ["company_id", COMPANY_A]]);
    expect(view.eligibility.classification).toBe("READY_FOR_REVIEW");
    expect(present(view, "lessons").contentId).toBe(lessons.id);
    expect(JSON.stringify(view)).not.toContain("ORPHAN-COPY");
    expect(view.completeness.excludedRowCount).toBe(0);
  });

  it("does not read or expose content for a job without generated content (in progress, FAILED, CANCELLED)", async () => {
    for (const status of ["QUEUED", "GENERATING", "FAILED", "CANCELLED"]) {
      const db = useDb(seed({ job: { status } }));
      const view = await readFound();
      expect(view.package.state).toBe("not_generated");
      expect(view.content).toBeNull();
      expect(view.eligibility.classification).toBe("NOT_REVIEWABLE");
      expect(view.grounding).toMatchObject({ status: "not_evaluated", warnings: [], errors: [], sourceReferences: [] });
      expect(db.calls.some((call) => call.table === "generated_content")).toBe(false);
      expect(JSON.stringify(view)).not.toContain("LESSON-BODY-A");
    }
  });

  it("approved, published and rejected packages are readable but not reviewable", async () => {
    for (const status of ["APPROVED", "PUBLISHED", "REJECTED"]) {
      useDb(seed({ job: { status }, content: contentRows().map((row) => ({ ...row, status })) }));
      const view = await readFound();
      expect(view.package.state).toBe("generated");
      expect(view.eligibility).toMatchObject({ classification: "NOT_REVIEWABLE", eligible: false, approvalAvailable: false });
      expect(present(view, "summary").status).toBe(status);
    }
  });
});

describe("evaluator integration", () => {
  it("13 + 14. the accepted evaluator receives the RLS rows, the privileged pin and the actual source document", async () => {
    const spy = jest.spyOn(eligibility, "evaluatePackageReviewEligibility");
    useDb(seed());
    let view: AiPackageView;
    let calls: typeof spy.mock.calls;
    try {
      view = await readFound();
    } finally {
      // mockRestore also clears the recorded calls, so they are copied first.
      calls = [...spy.mock.calls];
      spy.mockRestore();
    }
    expect(calls).toHaveLength(1);
    // The real evaluator ran (the spy passes through): its result is what the view reports.
    expect(view.eligibility.classification).toBe("READY_FOR_REVIEW");
    const input = calls[0][0];
    expect(input.verifiedCompanyId).toBe(COMPANY_A);
    expect(input.job).toEqual({
      id: JOB_A, company_id: COMPANY_A, policy_id: POLICY_A, policy_document_id: DOC_A, status: "READY_FOR_REVIEW", ...sourcePinFor(SOURCE_TEXT),
    });
    expect(input.rows).toHaveLength(9);
    expect(input.rows.every((row) => row.job_id === JOB_A)).toBe(true);
    expect(input.sourceDocument).toEqual({
      id: DOC_A, company_id: COMPANY_A, policy_id: POLICY_A, processing_status: "ready", extraction_version: 2,
      text_sha256: PIN.source_text_sha256, extracted_text: SOURCE_TEXT,
    });
  });

  it("13b. a row whose provenance differs from the privileged pin is INVALID_PROVENANCE", async () => {
    const rows = contentRows().map((row) => (row.content_type === "summary" ? contentRows({ pinText: CHANGED_TEXT })[0] : row));
    useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.eligibility.classification).toBe("INVALID_PROVENANCE");
    expect(present(view, "summary").provenance).toBe("hash_mismatch");
  });

  it("13c. an unpinned (legacy) job is INVALID_PROVENANCE", async () => {
    useDb(seed({ job: { source_text_sha256: null, source_extraction_version: null } }));
    const view = await readFound();
    expect(view.eligibility.classification).toBe("INVALID_PROVENANCE");
    expect(view.source.status).toBe("unverified");
  });

  it("14b. the source document is validated: changed text, missing document, unready document", async () => {
    useDb(seed({ document: documentRow({}, CHANGED_TEXT) }));
    expect((await readFound()).eligibility.classification).toBe("SOURCE_CHANGED");

    useDb(seed({ document: null }));
    const missing = await readFound();
    expect(missing.eligibility.classification).toBe("SOURCE_UNAVAILABLE");
    expect(missing.package.sourceDocument).toBeNull();

    useDb(seed({ document: { processing_status: "extracting" } }));
    const unready = await readFound();
    expect(unready.eligibility.classification).toBe("SOURCE_UNAVAILABLE");
    expect(unready.source).toEqual({ status: "unavailable", code: "source_not_extracted" });
  });

  it("15. extracted text is read for server-side validation only", async () => {
    const db = useDb(seed());
    const view = await readFound();
    const documentRead = db.calls.find((call) => call.table === "policy_documents")!;
    expect(documentRead.columns).toContain("extracted_text");
    expect(documentRead.columns).not.toContain("storage_path");
    expect(documentRead.filters).toEqual([["id", DOC_A], ["company_id", COMPANY_A]]);
    expect(JSON.stringify(view)).not.toContain("FULL-SOURCE-TEXT-MARKER");
  });

  it("16 + 17 + 18. the result never contains source text, storage paths, the pin or document hash", async () => {
    useDb(seed());
    const serialized = JSON.stringify(await readFound());
    expect(serialized).not.toContain(SOURCE_TEXT);
    expect(serialized).not.toContain("FULL-SOURCE-TEXT-MARKER");
    expect(serialized).not.toContain("extracted_text");
    expect(serialized).not.toContain(STORAGE_PATH_A);
    expect(serialized).not.toContain("storage_path");
    expect(serialized).not.toContain(PIN.source_text_sha256);
    expect(serialized).not.toContain("source_text_sha256");
    expect(serialized).not.toContain("text_sha256");
    expect(serialized).not.toContain(WORKER_TOKEN);
  });
});

describe("grounding", () => {
  it("19. warnings and errors are preserved with their severities, with the evaluator's R9.5 decision", async () => {
    const issues = [
      { message: "Lesson wording differs slightly from section 1", severity: "warning" as const },
      { message: "Quiz states a rule the policy does not contain", severity: "error" as const },
    ];
    useDb(seed({ content: contentRows({ grounding: { issues } }) }));
    const view = await readFound();
    expect(view.grounding.warnings).toEqual([issues[0]]);
    expect(view.grounding.errors).toEqual([issues[1]]);
    expect(view.eligibility.classification).toBe("GROUNDING_BLOCKED");
    const expected = groundingDecisionSummary(evaluateGroundingDecision(payload({ issues }).grounding, {
      threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: DOC_A,
    }));
    expect(view.grounding.decision).toEqual(expected);
    expect(view.grounding.notice).toBe(GROUNDING_NOTICE);
    expect(GROUNDING_NOTICE).toBe("Grounding is an automated consistency check. It is not proof of factual accuracy and does not approve content.");
  });

  it("19b. a warning-only package stays reviewable and exposes its verdict and references", async () => {
    useDb(seed({ content: contentRows({ grounding: { issues: [{ message: "Minor wording difference", severity: "warning" }], confidence: 0.86 } }) }));
    const view = await readFound();
    expect(view.eligibility.classification).toBe("READY_FOR_REVIEW");
    expect(view.grounding).toMatchObject({
      status: "evaluated", grounded: true, errors: [], warnings: [{ severity: "warning", message: "Minor wording difference" }],
      sourceReferences: [reference()],
    });
    expect(view.grounding.decision).toMatchObject({ outcome: "eligible", confidence: 0.86, threshold: 0.7, warningIssueCount: 1 });
  });

  it("19c. malformed grounding data fails closed through the evaluator", async () => {
    const rows = contentRows().map((row) => (row.content_type === "grounding"
      ? { ...row, content: { ...(row.content as Row), data: { grounded: "yes", confidence: "high", issues: [{ severity: "fatal", message: "x" }], sourceReferences: null } } }
      : row));
    useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.eligibility.classification).toBe("GROUNDING_BLOCKED");
    expect(view.grounding.decision?.reasons).toContain("INVALID_GROUNDING_RESULT");
    expect(view.grounding).toMatchObject({ grounded: null, warnings: [], errors: [], sourceReferences: [] });
  });
});

describe("read-only and safe failures", () => {
  it("20. no insert, update, upsert, delete or RPC is issued on any path", async () => {
    const db = useDb(seed());
    await readFound();
    await readAiPackage({ jobId: JOB_B, verifiedCompanyId: COMPANY_A });
    useDb(seed({ job: { status: "FAILED" } }));
    await readFound();
    expect(db.writes).toEqual([]);
    expect(mockState.db!.writes).toEqual([]);
    expect(db.calls.every((call) => call.op === "select")).toBe(true);
  });

  it.each<[AiPackageReadErrorStage, string, ClientKind, Fault["kind"]]>([
    ["job", "ai_generation_jobs", "user", "error"],
    ["job", "ai_generation_jobs", "user", "throw"],
    ["pin", "ai_generation_jobs", "admin", "error"],
    ["content", "generated_content", "user", "error"],
    ["policy", "policies", "user", "throw"],
    ["document", "policy_documents", "user", "error"],
  ])("21. a %s read failure (%s, %s client, %s) becomes a fixed AiPackageReadError", async (stage, table, client, kind) => {
    useDb(seed(), { faults: [{ table, client, kind }] });
    const error = await readAiPackage({ jobId: JOB_A, verifiedCompanyId: COMPANY_A }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AiPackageReadError);
    expect((error as AiPackageReadError).stage).toBe(stage);
    expect((error as Error).message).toBe(`AI package read failed (${stage}).`);
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain("statement timeout");
    expect(String((error as Error).message)).not.toMatch(/ECONNREFUSED|57014|relation/);
  });

  it("21b. a job read failure never falls through to a privileged read", async () => {
    const db = useDb(seed(), { faults: [{ table: "ai_generation_jobs", client: "user", kind: "error" }] });
    await expect(readAiPackage({ jobId: JOB_A, verifiedCompanyId: COMPANY_A })).rejects.toBeInstanceOf(AiPackageReadError);
    expect(db.calls.some((call) => call.client === "admin")).toBe(false);
  });

  it("22b. another company's content never appears in an own-company package", async () => {
    useDb(seed());
    const serialized = JSON.stringify(await readFound());
    expect(serialized).not.toContain("COMPANY-B-MARKER");
    expect(serialized).not.toContain(COMPANY_B);
    expect(serialized).not.toContain(JOB_B);
  });

  it("22c. a mis-scoped session that returns another company's rows cannot leak them into the package", async () => {
    // RLS bypassed entirely, with company B rows claiming company A's job id: the explicit company
    // filters on every query still exclude them (the evaluator would also withhold them as non-members).
    const foreign = contentRows({ companyId: COMPANY_B, idPrefix: "b2000000-0000-4000-8000-0000000c009", marker: "FOREIGN-ROW" });
    useDb(seed({ extraContent: foreign }), { rlsCompanyId: "*" });
    const view = await readFound();
    expect(view.completeness.duplicateTypes).toEqual([]);
    expect(JSON.stringify(view)).not.toContain("FOREIGN-ROW");
    expect(view.eligibility.classification).toBe("READY_FOR_REVIEW");
  });
});

// ---------------------------------------------------------------------------
// Stage R10.2-1: package digest, grounding acknowledgement, approval constraints, UUID normalisation
// ---------------------------------------------------------------------------

const KNOWN_JOB = "0f0f0f0f-1111-4222-8333-444455556666";
/** One fixed hash per type: "1"x64 for summary ... "9"x64 for grounding. */
const KNOWN_ENTRIES = PACKAGE_CONTENT_TYPES.map((type, index) => ({ contentType: type, contentSha256: String(index + 1).repeat(64) }));
/** sha256 of the canonical string for KNOWN_JOB and KNOWN_ENTRIES, computed independently of the service. */
const KNOWN_DIGEST = "8e7bfc3341ab5ccb18156c3027b718d15820c6f98d76302d65aebdd2def2ec2a";

/** The digest recomputed independently from stored rows: only the job id and the nine content hashes. */
function expectedDigest(jobId: string, rows: Row[]) {
  const lines = PACKAGE_CONTENT_TYPES.map((type) => `${type}:${rows.find((row) => row.content_type === type && row.job_id === jobId)!.content_sha256}\n`).join("");
  return createHash("sha256").update(`${jobId}\n${lines}`, "utf8").digest("hex");
}

const WARNING = { message: "Lesson wording differs slightly from section 1", severity: "warning" as const };

describe("R10.2-1 package digest", () => {
  it("1. matches the known SHA-256 for a fixed canonical input", () => {
    expect(computePackageDigest(KNOWN_JOB, KNOWN_ENTRIES)).toBe(KNOWN_DIGEST);
    const canonical = `${KNOWN_JOB}\n${PACKAGE_CONTENT_TYPES.map((type, i) => `${type}:${String(i + 1).repeat(64)}\n`).join("")}`;
    expect(createHash("sha256").update(canonical, "utf8").digest("hex")).toBe(KNOWN_DIGEST);
  });

  it("2. uses the canonical type order whatever the entry or database row order", async () => {
    expect(computePackageDigest(KNOWN_JOB, [...KNOWN_ENTRIES].reverse())).toBe(KNOWN_DIGEST);
    useDb(seed());
    const ordered = (await readFound()).packageDigest;
    useDb(seed({ content: contentRows().reverse() }));
    expect((await readFound()).packageDigest).toBe(ordered);
    expect(ordered).toBe(expectedDigest(JOB_A, contentRows()));
  });

  it("3 + 4. a different job id or any one changed content hash changes the digest", () => {
    expect(computePackageDigest("0f0f0f0f-1111-4222-8333-444455556667", KNOWN_ENTRIES)).not.toBe(KNOWN_DIGEST);
    const seen = new Set([KNOWN_DIGEST]);
    for (const type of PACKAGE_CONTENT_TYPES) {
      const changed = KNOWN_ENTRIES.map((entry) => (entry.contentType === type ? { ...entry, contentSha256: "a".repeat(64) } : entry));
      const digest = computePackageDigest(KNOWN_JOB, changed)!;
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(seen.has(digest)).toBe(false);
      seen.add(digest);
    }
  });

  it("5 + 6 + 7 + 8. missing, duplicate, unexpected or invalid hashes give null (helper)", () => {
    expect(computePackageDigest(KNOWN_JOB, KNOWN_ENTRIES.slice(1))).toBeNull();
    expect(computePackageDigest(KNOWN_JOB, [...KNOWN_ENTRIES.slice(1), KNOWN_ENTRIES[1]])).toBeNull();
    expect(computePackageDigest(KNOWN_JOB, [...KNOWN_ENTRIES.slice(1), { contentType: "risk_insight", contentSha256: "1".repeat(64) }])).toBeNull();
    expect(computePackageDigest(KNOWN_JOB, [...KNOWN_ENTRIES, { contentType: "risk_insight", contentSha256: "1".repeat(64) }])).toBeNull();
    for (const bad of ["A".repeat(64), "1".repeat(63), `${"1".repeat(63)}g`, "", null]) {
      expect(computePackageDigest(KNOWN_JOB, KNOWN_ENTRIES.map((entry, i) => (i === 4 ? { ...entry, contentSha256: bad } : entry)))).toBeNull();
    }
    expect(computePackageDigest(KNOWN_JOB.toUpperCase(), KNOWN_ENTRIES)).toBeNull();
    expect(computePackageDigest("not-a-uuid", KNOWN_ENTRIES)).toBeNull();
  });

  it("5b + 6b + 7b + 8b. the package view gives null for missing, duplicate, unexpected and invalid-hash rows", async () => {
    useDb(seed({ content: contentRows().filter((row) => row.content_type !== "flashcards") }));
    expect((await readFound()).packageDigest).toBeNull();

    const rows = contentRows();
    const lessons = rows.find((row) => row.content_type === "lessons")!;
    useDb(seed({ content: [...rows, { ...lessons, id: "a1000000-0000-4000-8000-0000000c0099" }] }));
    expect((await readFound()).packageDigest).toBeNull();

    useDb(seed({ content: [...rows, { ...lessons, id: "a1000000-0000-4000-8000-0000000c0098", content_type: "risk_insight" }] }));
    expect((await readFound()).packageDigest).toBeNull();

    useDb(seed({ content: rows.map((row) => (row.content_type === "summary" ? { ...row, content_sha256: "NOT-A-HASH" } : row)) }));
    expect((await readFound()).packageDigest).toBeNull();
  });

  it("5c. a job without generated content has a null digest", async () => {
    useDb(seed({ job: { status: "FAILED" } }));
    expect((await readFound()).packageDigest).toBeNull();
  });

  it("9. a complete mixed-status package keeps its digest but stays NOT_REVIEWABLE", async () => {
    const rows = contentRows().map((row) => (row.content_type === "lessons" ? { ...row, status: "APPROVED" } : row));
    useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.packageDigest).toBe(expectedDigest(JOB_A, rows));
    expect(view.eligibility).toMatchObject({ classification: "NOT_REVIEWABLE", eligible: false });
  });

  it("10. the digest covers only the job id and the nine content hashes (no pin, no source text)", async () => {
    useDb(seed());
    const view = await readFound();
    expect(view.packageDigest).toBe(expectedDigest(JOB_A, contentRows()));
    // A changed source (different pin text) leaves the digest unchanged: the pin is not an input.
    useDb(seed({ job: sourcePinFor(CHANGED_TEXT), document: documentRow({}, CHANGED_TEXT) }));
    expect((await readFound()).packageDigest).toBe(view.packageDigest);
    expect(JSON.stringify(view)).not.toContain(PIN.source_text_sha256);
  });

  it("11 + 30. uppercase and lowercase job ids read the same package with the same digest", async () => {
    useDb(seed());
    const lower = await readFound(JOB_A);
    const upper = await readFound(JOB_A.toUpperCase());
    expect(upper.packageDigest).toBe(lower.packageDigest);
    expect(upper.package.jobId).toBe(JOB_A);
    expect(upper.packageDigest).toBe(expectedDigest(JOB_A, contentRows()));
  });
});

describe("R10.2-1 grounding acknowledgement", () => {
  const groundingRow = (rows: Row[]) => rows.find((row) => row.content_type === "grounding")!;

  it("12 + 18 + 19. an eligible grounding result with warnings requires acknowledgement of exactly that row and count", async () => {
    const rows = contentRows({ grounding: { issues: [WARNING, { ...WARNING, message: "Second warning" }] } });
    useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.groundingAcknowledgement).toEqual({ required: true, groundingContentSha256: groundingRow(rows).content_sha256, warningCount: 2 });
    expect(view.groundingAcknowledgement.warningCount).toBe(view.grounding.decision?.warningIssueCount);
    expect(present(view, "grounding").contentSha256).toBe(view.groundingAcknowledgement.groundingContentSha256);
  });

  it("13. an eligible grounding result without warnings needs no acknowledgement", async () => {
    useDb(seed());
    expect((await readFound()).groundingAcknowledgement).toEqual({ required: false, groundingContentSha256: null, warningCount: 0 });
  });

  it.each<[string, Partial<ContentGroundingResult>, string]>([
    ["NOT_GROUNDED", { grounded: false }, "NOT_GROUNDED"],
    ["CONFIDENCE_BELOW_THRESHOLD", { confidence: 0.5 }, "CONFIDENCE_BELOW_THRESHOLD"],
    ["ERROR_ISSUES_PRESENT", { issues: [WARNING, { message: "Invented rule", severity: "error" }] }, "ERROR_ISSUES_PRESENT"],
    ["NO_REFERENCES", { sourceReferences: [] }, "NO_REFERENCES"],
  ])("14. the hard blocker %s can never be acknowledged, even with warnings present", async (_label, patch, reason) => {
    const issues = patch.issues ?? [WARNING];
    useDb(seed({ content: contentRows({ grounding: { ...patch, issues } }) }));
    const view = await readFound();
    expect(view.grounding.decision?.reasons).toContain(reason);
    expect(view.groundingAcknowledgement.required).toBe(false);
    expect(view.groundingAcknowledgement.groundingContentSha256).toBeNull();
    expect(view.groundingAcknowledgement.warningCount).toBe(1);
    expect(view.eligibility.classification).toBe("GROUNDING_BLOCKED");
  });

  it("14b. INVALID_GROUNDING_RESULT can never be acknowledged", async () => {
    const rows = contentRows().map((row) => (row.content_type === "grounding"
      ? { ...row, content: { ...(row.content as Row), data: { grounded: true, confidence: 0.9, issues: [WARNING, { severity: "fatal", message: "x" }], sourceReferences: [reference()] } } }
      : row));
    useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.grounding.decision?.reasons).toContain("INVALID_GROUNDING_RESULT");
    expect(view.groundingAcknowledgement).toEqual({ required: false, groundingContentSha256: null, warningCount: 1 });
  });

  it("15 + 16. a missing or duplicated grounding row makes acknowledgement unavailable", async () => {
    useDb(seed({ content: contentRows({ grounding: { issues: [WARNING] } }).filter((row) => row.content_type !== "grounding") }));
    expect((await readFound()).groundingAcknowledgement).toEqual({ required: false, groundingContentSha256: null, warningCount: 0 });

    const rows = contentRows({ grounding: { issues: [WARNING] } });
    useDb(seed({ content: [...rows, { ...groundingRow(rows), id: "a1000000-0000-4000-8000-0000000c0097" }] }));
    expect((await readFound()).groundingAcknowledgement).toEqual({ required: false, groundingContentSha256: null, warningCount: 0 });
  });

  it("17. an invalid grounding content hash makes acknowledgement unavailable", async () => {
    const rows = contentRows({ grounding: { issues: [WARNING] } }).map((row) => (row.content_type === "grounding" ? { ...row, content_sha256: "bad" } : row));
    useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.groundingAcknowledgement.required).toBe(false);
    expect(view.groundingAcknowledgement.groundingContentSha256).toBeNull();
  });

  it("20. acknowledgement metadata does not change the R9.5 decision or the package eligibility", async () => {
    const rows = contentRows({ grounding: { issues: [WARNING] } });
    useDb(seed({ content: rows }));
    const view = await readFound();
    expect(view.eligibility).toEqual({ classification: "READY_FOR_REVIEW", eligible: true, reasons: [], approvalAvailable: false });
    expect(view.grounding.decision).toEqual(groundingDecisionSummary(evaluateGroundingDecision(payload({ issues: [WARNING] }).grounding, {
      threshold: GROUNDING_CONFIDENCE_THRESHOLD, trustedDocumentId: DOC_A,
    })));
  });
});

describe("R10.2-1 approval constraints (policy status, decision M9)", () => {
  it("21 + 24. an archived policy does not allow approval, and the eligibility classification is not rewritten", async () => {
    useDb(seed({ policy: { status: "archived" } }));
    const view = await readFound();
    expect(view.approvalConstraints).toEqual({ policyAllowsApproval: false });
    expect(view.package.policy?.status).toBe("archived");
    expect(view.eligibility).toEqual({ classification: "READY_FOR_REVIEW", eligible: true, reasons: [], approvalAvailable: false });
  });

  it("22. a missing policy or an unrecognised status fails closed", async () => {
    useDb(seed({ policy: null }));
    const missing = await readFound();
    expect(missing.package.policy).toBeNull();
    expect(missing.approvalConstraints.policyAllowsApproval).toBe(false);
    for (const status of ["published", "ARCHIVED", "", null]) {
      useDb(seed({ policy: { status } }));
      expect((await readFound()).approvalConstraints.policyAllowsApproval).toBe(false);
    }
  });

  it("23. draft and active policies allow approval (policies are created as draft)", async () => {
    for (const status of ["draft", "active"]) {
      useDb(seed({ policy: { status } }));
      expect((await readFound()).approvalConstraints).toEqual({ policyAllowsApproval: true });
    }
  });
});

describe("R10.2-1 UUID normalisation", () => {
  it("normaliseUuid lowercases valid UUIDs and rejects everything else", () => {
    expect(normaliseUuid(JOB_A)).toBe(JOB_A);
    expect(normaliseUuid(JOB_A.toUpperCase())).toBe(JOB_A);
    for (const bad of ["", "not-a-uuid", `${JOB_A}0`, JOB_A.replace(/-/g, ""), ` ${JOB_A}`, `{${JOB_A}}`, JOB_A.replace("a", "g"), null, 42, undefined]) {
      expect(normaliseUuid(bad)).toBeNull();
    }
  });

  it("25 + 26 + 27. lowercase, uppercase and mixed-case ids find the package with the lowercase id in every query", async () => {
    const mixed = JOB_A.split("").map((char, i) => (i % 2 ? char.toUpperCase() : char)).join("");
    for (const id of [JOB_A, JOB_A.toUpperCase(), mixed]) {
      const db = useDb(seed());
      const view = await readFound(id);
      expect(view.package.jobId).toBe(JOB_A);
      for (const call of db.calls.filter((c) => c.table === "ai_generation_jobs")) expect(call.filters[0]).toEqual(["id", JOB_A]);
      expect(db.calls.find((c) => c.table === "generated_content")!.filters[0]).toEqual(["job_id", JOB_A]);
    }
  });

  it("an uppercase verified company id is normalised too", async () => {
    useDb(seed());
    expect((await readFound(JOB_A, COMPANY_A.toUpperCase())).package.jobId).toBe(JOB_A);
  });

  it("28. a malformed id causes no database read", async () => {
    const db = useDb(seed());
    for (const id of [`${JOB_A.toUpperCase()}X`, JOB_A.replace("a", "z"), "A1000000-0000-4000-8000-00000000A00"]) {
      expect(await readAiPackage({ jobId: id, verifiedCompanyId: COMPANY_A })).toEqual({ kind: "not_found" });
    }
    expect(db.calls).toHaveLength(0);
  });

  it("29. another company's job in uppercase is still the safe not_found, with no privileged read", async () => {
    const db = useDb(seed());
    expect(await readAiPackage({ jobId: JOB_B.toUpperCase(), verifiedCompanyId: COMPANY_A })).toEqual({ kind: "not_found" });
    expect(db.calls.some((call) => call.client === "admin")).toBe(false);
  });
});

describe("R10.2-1 regression", () => {
  it("31. every R10.1B field is still present next to the three additive fields", async () => {
    useDb(seed());
    const view = await readFound();
    expect(Object.keys(view).sort()).toEqual(
      ["actions", "approvalConstraints", "completeness", "content", "eligibility", "grounding", "groundingAcknowledgement", "package", "packageDigest", "source"].sort(),
    );
    expect(Object.keys(view.package).sort()).toEqual(["attemptCount", "createdAt", "jobId", "jobStatus", "policy", "promptVersion", "sourceDocument", "state", "updatedAt"].sort());
  });

  it("36. reading a package still issues no write or RPC, with the new fields computed", async () => {
    const db = useDb(seed({ content: contentRows({ grounding: { issues: [WARNING] } }) }));
    const view = await readFound();
    expect(view.groundingAcknowledgement.required).toBe(true);
    expect(db.writes).toEqual([]);
    expect(db.calls.every((call) => call.op === "select")).toBe(true);
  });
});
