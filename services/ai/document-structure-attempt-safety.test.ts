import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";

// Recovery stage R4b.1: attempt-safe structure persistence. A stalled retry attempt must never
// delete or replace the structure row of a later attempt that claimed the document after it.
//
// The real chain runs: retry service -> extractAndPersistDocumentText -> R2 validated read -> v2
// extraction -> REAL G2c persistence (removeStaleDocumentStructure / persistDocumentStructure, not
// stubbed here). supabaseAdmin is an in-memory fake implementing migration 031's claim, the
// attempt-scoped multi-filter updates, and migration 030's composite foreign key
// (policy_document_id, company_id, text_sha256) ON UPDATE NO ACTION. pdf-parse is mocked (pdf.js
// cannot load in Jest), with per-call text and a hook to interleave a second attempt. Job creation
// is injected. No database, network or AI provider.
//
// What these tests can prove: the order and filters of every write each attempt sends, and that a
// stale attempt sends no structure delete and no structure upsert in each interleaving modelled.
// What they cannot prove: PostgreSQL's own atomicity. That rests on the single conditional
// "ready" UPDATE (id + extracting + exact processing_started_at) and on the claim refusing "ready"
// documents, whose real two-session behaviour was proven on PostgreSQL in the R4a gate.

jest.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn(), storage: { from: jest.fn() } } }));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("pdfjs-dist/legacy/build/pdf.worker.mjs", () => {
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: {} };
  return { WorkerMessageHandler: {} };
});
const mockPdf: { texts: string[]; hooks: Array<null | (() => Promise<void>)> } = { texts: [], hooks: [] };
const DEFAULT_TEXT = "Synthetic policy text for attempt safety, long enough to be saved as ready.";
jest.mock("pdf-parse", () => ({
  PDFParse: jest.fn().mockImplementation(() => ({
    getInfo: jest.fn(async () => ({ total: 1 })),
    getText: jest.fn(async () => {
      // This call's text is fixed before the hook runs, so a nested attempt gets the next one.
      const text = mockPdf.texts.shift() ?? DEFAULT_TEXT;
      const hook = mockPdf.hooks.shift();
      if (hook) await hook();
      return { total: 1, pages: [{ num: 1, text }], text };
    }),
    destroy: jest.fn(async () => undefined),
  })),
}));
const mockCreateJob = jest.fn(async () => ({ jobId: "job-held-1", status: "QUEUED" }) as unknown);
jest.mock("@/services/ai/ai-job.service", () => ({ createAiGenerationJob: (...args: unknown[]) => mockCreateJob(...(args as [])) }));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { retryPolicyDocumentExtraction } from "./policy-document-retry.service";
import { extractAndPersistDocumentText } from "./document-analysis.service";
import { isSameProcessingInstant, persistDocumentStructure, STRUCTURE_PERSISTENCE_CODES } from "./document-structure-persistence.service";
import { PDF_MIME_TYPE } from "./document-signature.service";
import { buildSyntheticPdf } from "@/test/fixtures/synthetic-pdf";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const DOC = "d0000000-0000-4000-8000-00000000000a";
const PDF = new Uint8Array(buildSyntheticPdf(1));
const TEXT_A = "Text extracted by the stalled attempt A, long enough to be saved as ready.";
const TEXT_B = "Text extracted by the later attempt B, which legitimately completed first.";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const TEN_MINUTES = 10 * 60 * 1000;
const POLICIES: Row[] = [{ id: POLICY, company_id: COMPANY }];

// ---------------------------------------------------------------------------------------------
// In-memory Supabase with migration 030's composite foreign key
// ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Filter = [op: "eq" | "neq", column: string, value: unknown];
type State = { documents: Row[]; structures: Row[]; now: number; beforeWrite?: (op: string, values: Row) => void };
type Log = {
  ops: string[];
  updates: Array<{ values: Row; filters: Filter[]; matched: number; error?: string }>;
  deletes: Array<{ filters: Filter[]; deleted: number }>;
  upserts: Array<{ row: Row; error?: string }>;
};

const matches = (row: Row, filters: Filter[]) => filters.every(([op, column, value]) => (op === "eq" ? row[column] === value : row[column] !== value));

function fakeSupabase(state: State): Log {
  const log: Log = { ops: [], updates: [], deletes: [], upserts: [] };
  let tick = 0;
  const filtered = <T extends object>(filters: Filter[], extra: T) => {
    const builder = {
      ...extra,
      eq(column: string, value: unknown) { filters.push(["eq", column, value]); return builder; },
      neq(column: string, value: unknown) { filters.push(["neq", column, value]); return builder; },
    };
    return builder;
  };

  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((tableName: unknown) => {
    const table = String(tableName);
    const rows = table === "policy_document_structures" ? state.structures : table === "policies" ? POLICIES : state.documents;
    return {
      select: (columns: string) => {
        const filters: Filter[] = [];
        return filtered(filters, {
          then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
            log.ops.push(`select:${table}:${columns}`);
            return Promise.resolve({ data: rows.filter((r) => matches(r, filters)).map((r) => ({ ...r })), error: null }).then(resolve, reject);
          },
        });
      },
      update: (values: Row) => {
        const filters: Filter[] = [];
        return filtered(filters, {
          select: async () => {
            state.beforeWrite?.(`update:${table}:${String(values.processing_status)}`, values);
            log.ops.push(`update:${table}:${String(values.processing_status)}`);
            const hit = state.documents.filter((r) => matches(r, filters));
            // Composite FK, ON UPDATE NO ACTION: a referenced (id, company_id, text_sha256) cannot change.
            const blocked = hit.some((doc) => "text_sha256" in values && values.text_sha256 !== doc.text_sha256
              && state.structures.some((s) => s.policy_document_id === doc.id && s.company_id === doc.company_id && s.text_sha256 === doc.text_sha256));
            if (blocked) {
              log.updates.push({ values, filters, matched: 0, error: "23503" });
              return { data: null, error: { code: "23503", message: "synthetic foreign key violation" } };
            }
            hit.forEach((r) => Object.assign(r, values));
            log.updates.push({ values, filters, matched: hit.length });
            return { data: hit.map((r) => ({ id: r.id })), error: null };
          },
        });
      },
      delete: () => {
        const filters: Filter[] = [];
        return filtered(filters, {
          then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
            state.beforeWrite?.(`delete:${table}`, {});
            log.ops.push(`delete:${table}`);
            const doomed = state.structures.filter((r) => matches(r, filters));
            state.structures = state.structures.filter((r) => !doomed.includes(r));
            log.deletes.push({ filters, deleted: doomed.length });
            return Promise.resolve({ data: null, error: null }).then(resolve, reject);
          },
        });
      },
      upsert: (row: Row) => ({
        select: async () => {
          state.beforeWrite?.(`upsert:${table}`, row);
          log.ops.push(`upsert:${table}`);
          const parent = state.documents.find((d) => d.id === row.policy_document_id && d.company_id === row.company_id && d.text_sha256 === row.text_sha256);
          if (!parent) {
            log.upserts.push({ row, error: "23503" });
            return { data: null, error: { code: "23503", message: "synthetic foreign key violation" } };
          }
          state.structures = [...state.structures.filter((s) => s.policy_document_id !== row.policy_document_id), { ...row }];
          log.upserts.push({ row });
          return { data: [{ policy_document_id: row.policy_document_id }], error: null };
        },
      }),
    };
  });

  // Migration 031's claim, in memory (the real function was tested on PostgreSQL in the R4a gate).
  (supabaseAdmin.rpc as unknown as jest.Mock).mockImplementation(async (_name: unknown, args: unknown) => {
    log.ops.push("rpc:claim");
    const { p_policy_document_id: id, p_company_id: company, p_policy_id: policy } = args as Record<string, string>;
    const row = state.documents.find((r) => r.id === id && r.company_id === company && r.policy_id === policy);
    const started = row ? Date.parse(String(row.processing_started_at ?? row.created_at)) : NaN;
    const eligible = row && (row.processing_status === "failed"
      || ((row.processing_status === "queued" || row.processing_status === "extracting") && started < state.now - TEN_MINUTES));
    if (!eligible) return { data: [], error: null };
    tick += 1;
    const token = new Date(state.now + tick).toISOString();
    Object.assign(row, { processing_status: "extracting", processing_started_at: token });
    return { data: [{ policy_document_id: id, processing_started_at: token }], error: null };
  });

  (supabaseAdmin.storage.from as unknown as jest.Mock).mockImplementation(() => ({
    download: () => ({
      asStream: async () => ({ data: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(PDF); c.close(); } }), error: null }),
    }),
  }));
  return log;
}

function documentRow(overrides: Row = {}): Row {
  return {
    id: DOC, company_id: COMPANY, policy_id: POLICY, storage_path: `${COMPANY}/${POLICY}/policy.pdf`, file_name: "policy.pdf",
    file_type: PDF_MIME_TYPE, file_size: PDF.length, processing_status: "failed", created_at: new Date(Date.now() - 60_000).toISOString(),
    processing_started_at: null, extracted_text: null, extraction_version: null, text_sha256: null, parser_versions: null, page_count: null,
    ...overrides,
  };
}
function setup(row: Row = documentRow(), structures: Row[] = []) {
  const state: State = { documents: [row], structures, now: Date.now() };
  return { state, log: fakeSupabase(state) };
}
const retry = () => retryPolicyDocumentExtraction({ policyDocumentId: DOC, companyId: COMPANY, policyId: POLICY, requestedBy: ADMIN });

/** Attempt A stalls inside its parser call; the claim window passes and attempt B runs to completion. */
function stallAThenRunB(state: State, onBDone: (outcome: unknown) => void = () => undefined) {
  mockPdf.texts = [TEXT_A, TEXT_B];
  mockPdf.hooks = [
    async () => {
      state.now = Date.parse(String(state.documents[0].processing_started_at)) + TEN_MINUTES + 60_000;
      onBDone(await retry());
    },
    null,
  ];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPdf.texts = [];
  mockPdf.hooks = [];
  mockCreateJob.mockImplementation(async () => ({ jobId: "job-held-1", status: "QUEUED" }));
});

// ---------------------------------------------------------------------------------------------
// Stale structure deletion
// ---------------------------------------------------------------------------------------------

describe("R4b.1 stale structure deletion protection", () => {
  it("a stalled attempt A does not delete the structure that a later attempt B persisted", async () => {
    const { state, log } = setup();
    let outcomeB: unknown;
    stallAThenRunB(state, (o) => { outcomeB = o; });

    const outcomeA = await retry();

    expect(outcomeB).toEqual({ kind: "extracted", documentId: DOC, structureStatus: "ready", job: { status: "held", jobId: "job-held-1" } });
    expect(outcomeA).toEqual({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "processing_error" });
    // B's text, token and structure row are all intact.
    const doc = state.documents[0];
    expect(doc).toMatchObject({ processing_status: "ready", extracted_text: TEXT_B, text_sha256: sha(TEXT_B) });
    expect(state.structures).toHaveLength(1);
    expect(state.structures[0]).toMatchObject({ policy_document_id: DOC, company_id: COMPANY, text_sha256: sha(TEXT_B), structure_status: "ready" });
    // No retry attempt sent a structure delete at all; A sent exactly one upsert-free, scoped status pair.
    expect(log.deletes).toEqual([]);
    expect(log.upserts).toHaveLength(1);
    expect(log.upserts[0].row.text_sha256).toBe(sha(TEXT_B));
    // A's "ready" and "failed" writes both matched nothing.
    const aWrites = log.updates.filter((u) => u.values.extracted_text === TEXT_A || (u.values.processing_status === "failed"));
    expect(aWrites.map((u) => u.matched)).toEqual([0, 0]);
    // One held job, for B only.
    expect(mockCreateJob).toHaveBeenCalledTimes(1);
  });

  it("fails closed if a retryable document unexpectedly holds a structure row for other text", async () => {
    const oldHash = sha("Older text that somehow kept a structure row.");
    const { state, log } = setup(documentRow({ text_sha256: oldHash, extraction_version: 2 }), [
      { policy_document_id: DOC, company_id: COMPANY, text_sha256: oldHash, structure_status: "ready" },
    ]);
    mockPdf.texts = [TEXT_A];

    await expect(retry()).resolves.toEqual({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "processing_error" });

    // Nothing was deleted; the foreign key refused the text change; the attempt was marked failed.
    expect(log.deletes).toEqual([]);
    expect(log.upserts).toEqual([]);
    expect(state.structures).toEqual([{ policy_document_id: DOC, company_id: COMPANY, text_sha256: oldHash, structure_status: "ready" }]);
    expect(state.documents[0]).toMatchObject({ processing_status: "failed", text_sha256: oldHash, extracted_text: null });
    expect(log.updates.find((u) => u.values.processing_status === "ready")?.error).toBe("23503");
    expect(mockCreateJob).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Stale structure write
// ---------------------------------------------------------------------------------------------

describe("R4b.1 stale structure write protection", () => {
  it("a stalled attempt A with the same text as B never upserts over B's structure", async () => {
    const { state, log } = setup();
    stallAThenRunB(state);
    mockPdf.texts = [TEXT_B, TEXT_B];

    await expect(retry()).resolves.toEqual({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "processing_error" });

    expect(log.upserts).toHaveLength(1); // B's only
    expect(log.deletes).toEqual([]);
    expect(state.structures).toHaveLength(1);
    expect(mockCreateJob).toHaveBeenCalledTimes(1);
  });

  it("refuses a structure write under a superseded attempt token, even when the text hash matches", async () => {
    const { state, log } = setup();
    mockPdf.texts = [TEXT_B];
    await retry(); // B: ready, structure persisted
    const tokenB = String(state.documents[0].processing_started_at);
    const structureB = { ...state.structures[0] };

    // A resumes with the same text under its own, older token: its ready write matches nothing, so
    // the extraction fails before the structure step, and no delete is sent.
    const staleToken = new Date(Date.parse(tokenB) - TEN_MINUTES - 1).toISOString();
    mockPdf.texts = [TEXT_B];
    const upsertsBefore = log.upserts.length;
    await expect(extractAndPersistDocumentText({ policyDocumentId: DOC, storagePath: String(state.documents[0].storage_path), fileType: PDF_MIME_TYPE, attempt: { processingStartedAt: staleToken } }))
      .rejects.toThrow();
    expect(log.upserts.length).toBe(upsertsBefore);
    expect(log.deletes).toEqual([]);
    expect(state.structures).toEqual([structureB]);
    expect(state.documents[0]).toMatchObject({ processing_status: "ready", processing_started_at: tokenB });
  });

  it.each([
    ["another attempt's token while ready", (tokenB: string) => ({ status: "ready", attempt: new Date(Date.parse(tokenB) - 1).toISOString() })],
    ["its own token while the row is extracting again", (tokenB: string) => ({ status: "extracting", attempt: tokenB })],
    ["its own token while the row is failed", (tokenB: string) => ({ status: "failed", attempt: tokenB })],
    ["an unparseable token", () => ({ status: "ready", attempt: "not-a-timestamp" })],
  ])("persistDocumentStructure writes nothing for %s (attempt_superseded)", async (_label, scenario) => {
    const { state, log } = setup();
    mockPdf.texts = [TEXT_B];
    // The real extraction result for B's text (written once, as a first attempt, to make it current).
    const { extraction } = await extractAndPersistDocumentText({ policyDocumentId: DOC, storagePath: String(state.documents[0].storage_path), fileType: PDF_MIME_TYPE, fileBytes: PDF });
    const tokenB = new Date(state.now + 5).toISOString();
    const { status, attempt } = scenario(tokenB);
    Object.assign(state.documents[0], { processing_status: status, processing_started_at: tokenB });
    const structuresBefore = state.structures.map((s) => ({ ...s }));
    const upsertsBefore = log.upserts.length;

    await expect(persistDocumentStructure({ policyDocumentId: DOC, extraction, attempt: { processingStartedAt: attempt } }))
      .resolves.toEqual({ status: "not_persisted", code: STRUCTURE_PERSISTENCE_CODES.attemptSuperseded });
    expect(log.upserts.length).toBe(upsertsBefore);
    expect(state.structures).toEqual(structuresBefore);
  });
});

// ---------------------------------------------------------------------------------------------
// Ownership change at the concurrency boundary
// ---------------------------------------------------------------------------------------------

describe("R4b.1 ownership change at the concurrency boundary", () => {
  it("B's claim lands just before A's ready write: A writes no text, no structure, no job", async () => {
    const { state, log } = setup();
    mockPdf.texts = [TEXT_A];
    const tokenB = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    state.beforeWrite = (op) => {
      if (op === "update:policy_documents:ready") {
        Object.assign(state.documents[0], { processing_status: "extracting", processing_started_at: tokenB });
        state.beforeWrite = undefined;
      }
    };

    await expect(retry()).resolves.toEqual({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "processing_error" });
    expect(state.documents[0]).toMatchObject({ processing_status: "extracting", processing_started_at: tokenB, extracted_text: null });
    expect(log.deletes).toEqual([]);
    expect(log.upserts).toEqual([]);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it("after A's ready write, a concurrent claim is refused, so A still owns the document when it writes the structure", async () => {
    const { state, log } = setup();
    mockPdf.texts = [TEXT_A];
    const claimsAfterReady: unknown[] = [];
    state.beforeWrite = (op) => {
      if (op === "upsert:policy_document_structures") {
        state.now += TEN_MINUTES * 10;
        claimsAfterReady.push((supabaseAdmin.rpc as unknown as jest.Mock)("claim_policy_document_extraction", { p_policy_document_id: DOC, p_company_id: COMPANY, p_policy_id: POLICY }));
      }
    };

    await expect(retry()).resolves.toMatchObject({ kind: "extracted", structureStatus: "ready", job: { status: "held" } });
    await expect(claimsAfterReady[0]).resolves.toEqual({ data: [], error: null });
    expect(state.structures).toHaveLength(1);
    expect(state.structures[0].text_sha256).toBe(sha(TEXT_A));
    expect(log.deletes).toEqual([]);
  });

  it("if the token changed between A's ready write and the structure step, A writes no structure and creates no job", async () => {
    const { state, log } = setup();
    mockPdf.texts = [TEXT_A];
    state.beforeWrite = (op) => {
      if (op === "update:policy_documents:ready") {
        // Applied right after A's ready UPDATE (defence in depth: no claim can do this to a ready row).
        queueMicrotask(() => { state.documents[0].processing_started_at = new Date(Date.now() + 99_999_999).toISOString(); });
        state.beforeWrite = undefined;
      }
    };

    await expect(retry()).resolves.toEqual({ kind: "extracted", documentId: DOC, structureStatus: "not_persisted", job: { status: "not_created" } });
    expect(log.upserts).toEqual([]);
    expect(state.structures).toEqual([]);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// First attempt (upload) compatibility
// ---------------------------------------------------------------------------------------------

describe("R4b.1 first-attempt compatibility", () => {
  it("an upload extraction (no attempt) still removes a stale structure, writes unscoped, and persists", async () => {
    const oldHash = sha("Text of an earlier extraction.");
    const { state, log } = setup(documentRow({ processing_status: "queued", text_sha256: oldHash, extraction_version: 2 }), [
      { policy_document_id: DOC, company_id: COMPANY, text_sha256: oldHash, structure_status: "ready" },
    ]);
    mockPdf.texts = [TEXT_A];

    const result = await extractAndPersistDocumentText({ policyDocumentId: DOC, storagePath: String(state.documents[0].storage_path), fileType: PDF_MIME_TYPE, fileBytes: PDF });

    expect(result.structurePersistence).toEqual({ status: "persisted", structureStatus: "ready", failureCode: null });
    expect(log.ops.filter((o) => !o.startsWith("select"))).toEqual([
      "update:policy_documents:extracting",
      "delete:policy_document_structures",
      "update:policy_documents:ready",
      "upsert:policy_document_structures",
    ]);
    expect(log.deletes).toEqual([{ filters: [["eq", "policy_document_id", DOC], ["neq", "text_sha256", sha(TEXT_A)]], deleted: 1 }]);
    expect(log.updates.find((u) => u.values.processing_status === "ready")!.filters).toEqual([["eq", "id", DOC]]);
    // The structure read keeps its original columns (no attempt columns needed).
    expect(log.ops).toContain("select:policy_documents:id, company_id, text_sha256, extraction_version");
    expect(state.structures).toHaveLength(1);
    expect(state.structures[0].text_sha256).toBe(sha(TEXT_A));
  });

  it("an upload extraction keeps the same-hash structure row (idempotent re-extraction)", async () => {
    const { state, log } = setup(documentRow({ processing_status: "queued" }));
    mockPdf.texts = [TEXT_A, TEXT_A];
    const input = { policyDocumentId: DOC, storagePath: String(state.documents[0].storage_path), fileType: PDF_MIME_TYPE, fileBytes: PDF };
    await extractAndPersistDocumentText(input);
    await extractAndPersistDocumentText(input);
    expect(log.deletes.map((d) => d.deleted)).toEqual([0, 0]);
    expect(log.upserts.filter((u) => !u.error)).toHaveLength(2);
    expect(state.structures).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Existing G2c / R4b behaviour under the attempt
// ---------------------------------------------------------------------------------------------

describe("R4b.1 keeps G2c and R4b behaviour", () => {
  it("a successful retry is attempt-scoped end to end and creates the held job only after persistence", async () => {
    const { state, log } = setup();
    mockPdf.texts = [TEXT_A];
    await expect(retry()).resolves.toEqual({ kind: "extracted", documentId: DOC, structureStatus: "ready", job: { status: "held", jobId: "job-held-1" } });
    const token = state.documents[0].processing_started_at;
    expect(log.updates.find((u) => u.values.processing_status === "ready")!.filters).toEqual([["eq", "id", DOC], ["eq", "processing_status", "extracting"], ["eq", "processing_started_at", token]]);
    expect(log.ops).toContain("select:policy_documents:id, company_id, text_sha256, extraction_version, processing_status, processing_started_at");
    expect(log.ops.indexOf("upsert:policy_document_structures")).toBeGreaterThan(log.ops.indexOf("update:policy_documents:ready"));
    expect(mockCreateJob).toHaveBeenCalledWith({ companyId: COMPANY, policyId: POLICY, policyDocumentId: DOC, createdBy: ADMIN, requestGeneration: false });
    expect(state.structures[0]).toMatchObject({ text_sha256: sha(TEXT_A), structure_status: "ready", company_id: COMPANY });
  });

  it("a failed structure write leaves the text ready and creates no job", async () => {
    const { state } = setup();
    mockPdf.texts = [TEXT_A];
    state.beforeWrite = (op, values) => {
      if (op === "upsert:policy_document_structures") values.company_id = "c0000000-0000-4000-8000-0000000000ff"; // FK refuses it
    };
    await expect(retry()).resolves.toEqual({ kind: "extracted", documentId: DOC, structureStatus: "not_persisted", job: { status: "not_created" } });
    expect(state.documents[0]).toMatchObject({ processing_status: "ready", text_sha256: sha(TEXT_A) });
    expect(state.structures).toEqual([]);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it("repeating the structure step under the owning attempt is idempotent", async () => {
    const { state, log } = setup();
    mockPdf.texts = [TEXT_A];
    const claim = await (supabaseAdmin.rpc as unknown as jest.Mock)("claim_policy_document_extraction", { p_policy_document_id: DOC, p_company_id: COMPANY, p_policy_id: POLICY }) as { data: Array<{ processing_started_at: string }> };
    const attempt = { processingStartedAt: claim.data[0].processing_started_at };
    const { extraction } = await extractAndPersistDocumentText({ policyDocumentId: DOC, storagePath: String(state.documents[0].storage_path), fileType: PDF_MIME_TYPE, attempt });
    await expect(persistDocumentStructure({ policyDocumentId: DOC, extraction, attempt })).resolves.toEqual({ status: "persisted", structureStatus: "ready", failureCode: null });
    expect(log.upserts.filter((u) => !u.error)).toHaveLength(2);
    expect(state.structures).toHaveLength(1);
  });

  it("still refuses a text hash mismatch under the owning attempt", async () => {
    const { state } = setup();
    mockPdf.texts = [TEXT_A];
    await retry();
    const attempt = { processingStartedAt: String(state.documents[0].processing_started_at) };
    // A real extraction result for other text, produced through a second document.
    state.documents.push(documentRow({ id: "d0000000-0000-4000-8000-00000000000b", processing_status: "queued" }));
    mockPdf.texts = [TEXT_B];
    const resultB = await extractAndPersistDocumentText({ policyDocumentId: "d0000000-0000-4000-8000-00000000000b", storagePath: `${COMPANY}/${POLICY}/policy.pdf`, fileType: PDF_MIME_TYPE, fileBytes: PDF });
    await expect(persistDocumentStructure({ policyDocumentId: DOC, extraction: resultB.extraction, attempt }))
      .resolves.toEqual({ status: "not_persisted", code: STRUCTURE_PERSISTENCE_CODES.documentTextMismatch });
  });
});

// ---------------------------------------------------------------------------------------------
// Token comparison
// ---------------------------------------------------------------------------------------------

describe("isSameProcessingInstant", () => {
  it.each([
    ["2026-11-13T10:00:00.123456+00:00", "2026-11-13 10:00:00.123456+00"],
    ["2026-11-13T10:00:00.123456+00:00", "2026-11-13T10:00:00.123456Z"],
    ["2026-11-13T12:00:00.1234+02:00", "2026-11-13T10:00:00.123400+00:00"],
    ["2026-11-13T10:00:00+00:00", "2026-11-13T10:00:00.000000Z"],
    ["2026-11-13T10:00:00.5+0530", "2026-11-13T04:30:00.5Z"],
  ])("treats %s and %s as the same instant", (a, b) => {
    expect(isSameProcessingInstant(a, b)).toBe(true);
  });

  it.each([
    ["2026-11-13T10:00:00.123456+00:00", "2026-11-13T10:00:00.123457+00:00"],
    ["2026-11-13T10:00:00.123+00:00", "2026-11-13T10:00:00.124+00:00"],
    ["2026-11-13T10:00:00+00:00", "2026-11-13T10:00:00+01:00"],
    ["2026-11-13T10:00:00", "2026-11-13T10:00:00"],
    ["not-a-timestamp", "not-a-timestamp"],
    [null, null],
    [undefined, "2026-11-13T10:00:00Z"],
  ])("does not match %s and %s", (a, b) => {
    expect(isSameProcessingInstant(a, b)).toBe(false);
  });
});
