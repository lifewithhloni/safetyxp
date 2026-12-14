import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";

// Recovery stage R4b: manual extraction retry. The real chain runs (retry service ->
// extractAndPersistDocumentText with an attempt -> R2 validated Storage read -> v2 extraction ->
// G2c metadata checks); supabaseAdmin is an in-memory fake that implements migration 031's claim
// rules, multi-filter updates, row reads and a counting stream download. pdf-parse is mocked as in
// the other extraction suites (pdf.js cannot load in Jest); DOCX runs through the real mammoth.
// Structure-row writes and job creation are injected. No database, network or AI provider.

jest.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn(), storage: { from: jest.fn() } } }));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("pdfjs-dist/legacy/build/pdf.worker.mjs", () => {
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: {} };
  return { WorkerMessageHandler: {} };
});
const mockPdf: { parsed: Buffer[]; fail: boolean; beforeText: null | (() => Promise<void>) } = { parsed: [], fail: false, beforeText: null };
const PDF_TEXT = "Synthetic retried policy text that is long enough to be saved as ready.";
jest.mock("pdf-parse", () => ({
  PDFParse: jest.fn().mockImplementation((options: unknown) => {
    mockPdf.parsed.push(Buffer.from((options as { data: Uint8Array }).data));
    return {
      getInfo: jest.fn(async () => ({ total: 1 })),
      getText: jest.fn(async () => {
        if (mockPdf.beforeText) await mockPdf.beforeText();
        if (mockPdf.fail) throw new Error("synthetic parser failure");
        return { total: 1, pages: [{ num: 1, text: PDF_TEXT }], text: PDF_TEXT };
      }),
      destroy: jest.fn(async () => undefined),
    };
  }),
}));
const mockPersist = jest.fn(async () => ({ status: "persisted", structureStatus: "ready", failureCode: null }) as unknown);
jest.mock("@/services/ai/document-structure-persistence.service", () => ({
  ...jest.requireActual<typeof import("@/services/ai/document-structure-persistence.service")>("@/services/ai/document-structure-persistence.service"),
  removeStaleDocumentStructure: jest.fn(async () => undefined),
  persistDocumentStructure: (...args: unknown[]) => mockPersist(...(args as [])),
}));
const mockCreateJob = jest.fn(async () => ({ jobId: "job-held-1", status: "QUEUED" }) as unknown);
jest.mock("@/services/ai/ai-job.service", () => ({ createAiGenerationJob: (...args: unknown[]) => mockCreateJob(...(args as [])) }));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { PolicyDocumentRetryError, retryPolicyDocumentExtraction } from "./policy-document-retry.service";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "./document-signature.service";
import { buildSyntheticPdf } from "@/test/fixtures/synthetic-pdf";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const OTHER_COMPANY = "c0000000-0000-4000-8000-00000000000b";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const OTHER_POLICY = "b0000000-0000-4000-8000-00000000000b";
const ADMIN = "a0000000-0000-4000-8000-00000000000a";
const DOC = "d0000000-0000-4000-8000-00000000000a";
const PDF = new Uint8Array(buildSyntheticPdf(1));
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const TEN_MINUTES = 10 * 60 * 1000;

async function realDocx(text: string): Promise<Uint8Array> {
  const JSZip = (await import("jszip" as string)).default ?? (await import("jszip" as string));
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return new Uint8Array(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

// ---------------------------------------------------------------------------------------------
// In-memory Supabase
// ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
type State = { documents: Row[]; policies: Row[]; objects: Map<string, Uint8Array>; now: number; claimError?: boolean; readError?: boolean };
let clockTick = 0;

function fakeSupabase(state: State) {
  const log = { audits: [] as Row[], ops: [] as string[], downloads: [] as string[], updates: [] as Array<{ values: Row; filters: Array<[string, unknown]>; matched: number }> };
  const matches = (row: Row, filters: Array<[string, unknown]>) => filters.every(([column, value]) => row[column] === value);
  const select = (rows: Row[], table: string) => {
    const filters: Array<[string, unknown]> = [];
    const builder = {
      eq(column: string, value: unknown) { filters.push([column, value]); return builder; },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        log.ops.push(`select:${table}`);
        if (state.readError && table === "policy_documents" && log.ops.filter((o) => o === "select:policy_documents").length === 1) {
          return Promise.resolve({ data: null, error: { message: "synthetic read error" } }).then(resolve, reject);
        }
        return Promise.resolve({ data: rows.filter((r) => matches(r, filters)).map((r) => ({ ...r })), error: null }).then(resolve, reject);
      },
    };
    return builder;
  };
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => ({
    insert: async (row: Row) => {
      if (table !== "audit_logs") throw new Error(`unexpected insert into ${String(table)}`);
      log.audits.push(row);
      return { error: null };
    },
    select: () => select(table === "policies" ? state.policies : state.documents, String(table)),
    update: (values: Row) => {
      const filters: Array<[string, unknown]> = [];
      const builder = {
        eq(column: string, value: unknown) { filters.push([column, value]); return builder; },
        select: async () => {
          log.ops.push(`update:${String(table)}:${String(values.processing_status)}`);
          const hit = state.documents.filter((r) => matches(r, filters));
          hit.forEach((r) => Object.assign(r, values));
          log.updates.push({ values, filters, matched: hit.length });
          return { data: hit.map((r) => ({ id: r.id })), error: null };
        },
      };
      return builder;
    },
  }));
  // Migration 031's claim, in memory (the real function is tested on PostgreSQL by the R4a gate).
  (supabaseAdmin.rpc as unknown as jest.Mock).mockImplementation(async (name: unknown, args: unknown) => {
    log.ops.push(`rpc:${String(name)}`);
    if (state.claimError) return { data: null, error: { code: "XX000", message: "synthetic claim error" } };
    const { p_policy_document_id: id, p_company_id: company, p_policy_id: policy } = args as Record<string, string>;
    const row = state.documents.find((r) => r.id === id && r.company_id === company && r.policy_id === policy);
    const policyOk = row && state.policies.some((p) => p.id === row.policy_id && p.company_id === row.company_id);
    const started = row ? Date.parse(String(row.processing_started_at ?? row.created_at)) : NaN;
    const eligible = row && policyOk && (row.processing_status === "failed"
      || ((row.processing_status === "queued" || row.processing_status === "extracting") && started < state.now - TEN_MINUTES));
    if (!eligible) return { data: [], error: null };
    clockTick += 1;
    const token = new Date(state.now + clockTick).toISOString();
    Object.assign(row, { processing_status: "extracting", processing_started_at: token });
    return { data: [{ policy_document_id: id, processing_started_at: token }], error: null };
  });
  (supabaseAdmin.storage.from as unknown as jest.Mock).mockImplementation(() => ({
    download: (path: string) => ({
      asStream: async () => {
        log.downloads.push(path);
        const bytes = state.objects.get(path);
        if (!bytes) return { data: null, error: { message: "Object not found" } };
        return { data: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } }), error: null };
      },
    }),
  }));
  return log;
}

function documentRow(overrides: Row = {}, bytes: Uint8Array = PDF): Row {
  return {
    id: DOC, company_id: COMPANY, policy_id: POLICY, storage_path: `${COMPANY}/${POLICY}/policy.pdf`, file_name: "policy.pdf",
    file_type: PDF_MIME_TYPE, file_size: bytes.length, processing_status: "failed", created_at: new Date(Date.now() - 60_000).toISOString(),
    processing_started_at: null, extracted_text: null, extraction_version: null, text_sha256: null, parser_versions: null, page_count: null,
    ...overrides,
  };
}
function setup(overrides: Partial<State> = {}, row: Row = documentRow(), bytes: Uint8Array = PDF) {
  const state: State = { documents: [row], policies: [{ id: POLICY, company_id: COMPANY }, { id: OTHER_POLICY, company_id: OTHER_COMPANY }], objects: new Map([[String(row.storage_path), bytes]]), now: Date.now(), ...overrides };
  return { state, log: fakeSupabase(state) };
}
const retry = (overrides: Partial<Parameters<typeof retryPolicyDocumentExtraction>[0]> = {}) =>
  retryPolicyDocumentExtraction({ policyDocumentId: DOC, companyId: COMPANY, policyId: POLICY, requestedBy: ADMIN, ...overrides });

beforeEach(() => {
  jest.clearAllMocks();
  mockPdf.parsed = [];
  mockPdf.fail = false;
  mockPdf.beforeText = null;
  mockPersist.mockImplementation(async () => ({ status: "persisted", structureStatus: "ready", failureCode: null }));
  mockCreateJob.mockImplementation(async () => ({ jobId: "job-held-1", status: "QUEUED" }));
});

// ---------------------------------------------------------------------------------------------
// Claim
// ---------------------------------------------------------------------------------------------

describe("retry claim (migration 031)", () => {
  it("claims first, then extracts, saves the text under the attempt and holds a job", async () => {
    const { state, log } = setup();
    const outcome = await retry();
    expect(outcome).toEqual({ kind: "extracted", documentId: DOC, structureStatus: "ready", job: { status: "held", jobId: "job-held-1" } });
    // The claim is the first database operation: no read-then-update claim.
    expect(log.ops[0]).toBe("rpc:claim_policy_document_extraction");
    expect(log.ops.filter((o) => o.startsWith("rpc:"))).toHaveLength(1);
    expect(log.ops).not.toContain("update:policy_documents:extracting");
    const row = state.documents[0];
    expect(row).toMatchObject({ processing_status: "ready", extracted_text: PDF_TEXT, extraction_version: 2, text_sha256: sha(PDF_TEXT), page_count: 1 });
    // The ready update was scoped to this attempt.
    const ready = log.updates.find((u) => u.values.processing_status === "ready")!;
    expect(ready.filters).toEqual([["id", DOC], ["processing_status", "extracting"], ["processing_started_at", row.processing_started_at]]);
    expect(ready.matched).toBe(1);
  });

  it("returns not_eligible without any download, update or job when the claim returns no row", async () => {
    const { log } = setup({}, documentRow({ processing_status: "ready" }));
    await expect(retry()).resolves.toEqual({ kind: "not_eligible" });
    expect(log.downloads).toEqual([]);
    expect(log.updates).toEqual([]);
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it.each([
    ["a document still within its 10-minute window", documentRow({ processing_status: "extracting", created_at: new Date().toISOString() })],
    ["a ready document", documentRow({ processing_status: "ready" })],
  ])("is not eligible for %s", async (_label, row) => {
    setup({}, row);
    await expect(retry()).resolves.toEqual({ kind: "not_eligible" });
  });

  it("treats another company's or policy's document as not eligible, without revealing it", async () => {
    const { log } = setup();
    await expect(retry({ companyId: OTHER_COMPANY })).resolves.toEqual({ kind: "not_eligible" });
    await expect(retry({ policyId: OTHER_POLICY })).resolves.toEqual({ kind: "not_eligible" });
    expect(log.downloads).toEqual([]);
  });

  it("throws a safe error (and changes nothing) when the claim itself fails", async () => {
    const { state, log } = setup({ claimError: true });
    const before = { ...state.documents[0] };
    await expect(retry()).rejects.toBeInstanceOf(PolicyDocumentRetryError);
    await expect(retry()).rejects.toThrow("The policy document retry could not be started (claim_failed).");
    expect(state.documents[0]).toEqual(before);
    expect(log.downloads).toEqual([]);
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: "retry_claim_failed" }));
  });

  it("lets only one of two simultaneous retries proceed past the claim", async () => {
    const { log } = setup();
    const outcomes = await Promise.all([retry(), retry()]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(["extracted", "not_eligible"]);
    expect(log.downloads).toHaveLength(1);
    expect(mockPdf.parsed).toHaveLength(1);
    expect(mockCreateJob).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------------------------
// R2 validated read
// ---------------------------------------------------------------------------------------------

describe("retry reads the stored file through R2", () => {
  it("passes exactly the validated PDF bytes to extraction, after one download", async () => {
    const { log } = setup();
    await retry();
    expect(log.downloads).toEqual([`${COMPANY}/${POLICY}/policy.pdf`]);
    expect(mockPdf.parsed).toHaveLength(1);
    expect(mockPdf.parsed[0].equals(Buffer.from(PDF))).toBe(true);
  });

  it("extracts a valid stored DOCX with the real mammoth", async () => {
    const text = "Synthetic retried DOCX policy text, long enough to be saved as ready.";
    const docx = await realDocx(text);
    const row = documentRow({ storage_path: `${COMPANY}/${POLICY}/procedure.docx`, file_name: "procedure.docx", file_type: DOCX_MIME_TYPE, file_size: docx.length }, docx);
    const { state, log } = setup({}, row, docx);
    const outcome = await retry();
    expect(outcome.kind).toBe("extracted");
    expect(log.downloads).toHaveLength(1);
    expect(state.documents[0]).toMatchObject({ processing_status: "ready", extracted_text: text, text_sha256: sha(text), page_count: null, parser_versions: { mammoth: "1.12.1" } });
  });

  it.each([
    ["a non-canonical stored path", { storage_path: `${OTHER_COMPANY}/${POLICY}/policy.pdf` }, PDF],
    ["a file size that differs from the record", { file_size: PDF.length + 1 }, PDF],
    ["a signature or type mismatch", { file_type: DOCX_MIME_TYPE }, PDF],
    ["an oversized stored object", { file_size: 4 * 1024 * 1024 }, (() => { const b = new Uint8Array(4 * 1024 * 1024 + 1); b.set(Buffer.from("%PDF-1.7\n")); return b; })()],
  ])("refuses %s: the attempt fails safely, nothing is parsed and no job is created", async (_label, overrides, bytes) => {
    const row = documentRow(overrides);
    const { state } = setup({ objects: new Map([[String(row.storage_path), bytes]]) }, row, bytes);
    await expect(retry()).resolves.toEqual({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "stored_file_invalid" });
    expect(mockPdf.parsed).toEqual([]);
    expect(mockCreateJob).not.toHaveBeenCalled();
    expect(state.documents[0].processing_status).toBe("failed");
  });

  it("refuses a document whose policy belongs to another company (claim and R2 both check it)", async () => {
    const { log } = setup({}, documentRow({ policy_id: OTHER_POLICY }));
    await expect(retry({ policyId: OTHER_POLICY })).resolves.toEqual({ kind: "not_eligible" });
    expect(log.downloads).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Extraction, persistence and the held job
// ---------------------------------------------------------------------------------------------

describe("retry extraction, persistence and held job", () => {
  it("runs extraction v2 and the G2c structure step for the saved text", async () => {
    setup();
    await retry();
    expect(mockPersist).toHaveBeenCalledTimes(1);
    const [{ policyDocumentId, extraction }] = mockPersist.mock.calls[0] as unknown as [{ policyDocumentId: string; extraction: { extractionVersion: number; textSha256: string; structureStatus: string } }];
    expect(policyDocumentId).toBe(DOC);
    expect(extraction).toMatchObject({ extractionVersion: 2, textSha256: sha(PDF_TEXT), structureStatus: "ready" });
  });

  it("marks the attempt failed on an extraction error, records why, and creates no job", async () => {
    mockPdf.fail = true;
    const { state, log } = setup();
    await expect(retry()).resolves.toEqual({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "unreadable" });
    expect(log.audits).toEqual([{
      company_id: COMPANY, user_id: ADMIN, action: "Document Extraction Failed", entity_type: "policy_document", entity_id: DOC,
      metadata: { policyId: POLICY, failureCode: "unreadable", trigger: "retry" },
    }]);
    expect(state.documents[0]).toMatchObject({ processing_status: "failed", extracted_text: null });
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it("keeps G2c semantics when the structure row is not written: text ready, no job", async () => {
    mockPersist.mockImplementation(async () => ({ status: "not_persisted", code: "structure_write_failed" }));
    const { state } = setup();
    await expect(retry()).resolves.toEqual({ kind: "extracted", documentId: DOC, structureStatus: "not_persisted", job: { status: "not_created" } });
    expect(state.documents[0]).toMatchObject({ processing_status: "ready", text_sha256: sha(PDF_TEXT) });
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it("creates the held job with requestGeneration false, for the verified company, policy, document and admin", async () => {
    setup();
    await retry();
    expect(mockCreateJob).toHaveBeenCalledTimes(1);
    expect(mockCreateJob).toHaveBeenCalledWith({ companyId: COMPANY, policyId: POLICY, policyDocumentId: DOC, createdBy: ADMIN, requestGeneration: false });
  });

  it("reuses the existing held job returned by the idempotent job service", async () => {
    mockCreateJob.mockImplementation(async () => ({ jobId: "existing-held-job", status: "QUEUED" }));
    setup();
    await expect(retry()).resolves.toMatchObject({ job: { status: "held", jobId: "existing-held-job" } });
    expect((mockCreateJob.mock.calls[0] as unknown as [{ requestGeneration: boolean }])[0].requestGeneration).toBe(false);
  });

  it("reports a job creation failure without repeating extraction", async () => {
    mockCreateJob.mockImplementation(async () => { throw new Error("synthetic job error"); });
    const { state, log } = setup();
    await expect(retry()).resolves.toEqual({ kind: "extracted", documentId: DOC, structureStatus: "ready", job: { status: "not_created" } });
    expect(log.downloads).toHaveLength(1);
    expect(mockPdf.parsed).toHaveLength(1);
    expect(state.documents[0].processing_status).toBe("ready");
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ error_code: "retry_job_not_created" }));
  });
});

// ---------------------------------------------------------------------------------------------
// Retry state
// ---------------------------------------------------------------------------------------------

describe("retry state safety", () => {
  it("never leaves a failed attempt stuck: it is failed again and the next retry succeeds", async () => {
    mockPdf.fail = true;
    const { state } = setup();
    await retry();
    expect(state.documents[0].processing_status).toBe("failed");
    mockPdf.fail = false;
    await expect(retry()).resolves.toMatchObject({ kind: "extracted" });
    expect(state.documents[0].processing_status).toBe("ready");
  });

  it("preserves unrelated metadata and existing text when an attempt fails", async () => {
    mockPdf.fail = true;
    const legacyText = "Legacy text saved before version 2, kept when a retry fails.";
    const { state } = setup({}, documentRow({ extracted_text: legacyText }));
    const before = { ...state.documents[0] };
    await retry();
    const after = state.documents[0];
    const unrelated = (row: Row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "processing_status" && key !== "processing_started_at"));
    expect(unrelated(after)).toEqual(unrelated(before));
    expect(after.extracted_text).toBe(legacyText);
  });

  it("marks the attempt failed when the claimed row cannot be read", async () => {
    const { state, log } = setup({ readError: true });
    await expect(retry()).resolves.toEqual({ kind: "failed", documentId: DOC, stage: "record" });
    expect(state.documents[0].processing_status).toBe("failed");
    const failed = log.updates.find((u) => u.values.processing_status === "failed")!;
    expect(failed.filters).toEqual(expect.arrayContaining([["processing_status", "extracting"], ["processing_started_at", expect.any(String)], ["company_id", COMPANY], ["policy_id", POLICY]]));
    expect(log.downloads).toEqual([]);
  });

  it("does not let a late, superseded attempt overwrite a newer attempt", async () => {
    const { state, log } = setup();
    const newerToken = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    // While the first attempt is extracting, a newer attempt claims the row (as after a 10-minute stall).
    mockPdf.beforeText = async () => {
      Object.assign(state.documents[0], { processing_status: "extracting", processing_started_at: newerToken });
    };
    await expect(retry()).resolves.toEqual({ kind: "failed", documentId: DOC, stage: "extraction", failureCode: "processing_error" });
    // The superseded attempt did not fail the document, so no failure event is recorded for it.
    expect(log.audits).toEqual([]);
    // Neither the old attempt's "ready" nor its "failed" write matched the newer attempt's row.
    expect(log.updates.filter((u) => u.values.processing_status === "ready" || u.values.processing_status === "failed").map((u) => u.matched)).toEqual([0, 0]);
    expect(state.documents[0]).toMatchObject({ processing_status: "extracting", processing_started_at: newerToken, extracted_text: null, text_sha256: null });
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it("logs no document content in any report", async () => {
    mockPdf.fail = true;
    setup();
    await retry();
    expect(JSON.stringify((reportServerError as jest.Mock).mock.calls)).not.toContain("Synthetic retried policy text");
  });
});
