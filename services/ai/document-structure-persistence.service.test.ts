import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";

// G2c-5: persistence of version 2 extraction metadata and document structures (migration 030).
// supabaseAdmin is replaced by an in-memory model of policy_documents and policy_document_structures
// that also enforces migration 030's composite foreign key (document, company, current text hash).
// pdf-parse is mocked as in document-extraction-v2.test.ts; the page tree is checked for real.
// No network, no database, no AI provider.

jest.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: jest.fn(), storage: { from: jest.fn() } } }));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("pdfjs-dist/legacy/build/pdf.worker.mjs", () => {
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: {} };
  return { WorkerMessageHandler: {} };
});
const mockPages: { current: Array<{ num: number; text: string }>; fail: boolean } = { current: [], fail: false };
jest.mock("pdf-parse", () => ({
  PDFParse: jest.fn().mockImplementation(() => ({
    getInfo: jest.fn(async () => ({ total: mockPages.current.length })),
    getText: jest.fn(async () => {
      if (mockPages.fail) throw new Error("synthetic parser failure");
      return { total: mockPages.current.length, pages: mockPages.current, text: "" };
    }),
    destroy: jest.fn(async () => undefined),
  })),
}));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { extractAndPersistDocumentText, MAX_EXTRACTED_TEXT_LENGTH, MAX_PDF_PAGES } from "./document-analysis.service";
import { buildExtractionResult, buildPdfCanonicalText, type DocumentExtractionResult } from "./document-extraction-v2";
import { hashDocumentStructure, type DocumentStructure } from "./document-structure.service";
import {
  ExtractionMetadataError,
  persistDocumentStructure,
  prepareExtractionMetadata,
  prepareStructureRecord,
  removeStaleDocumentStructure,
  STRUCTURE_PERSISTENCE_CODES,
} from "./document-structure-persistence.service";
import { buildSyntheticPdf } from "@/test/fixtures/synthetic-pdf";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const PDF_LIMITS = { format: "pdf" as const, maxTextLength: MAX_EXTRACTED_TEXT_LENGTH, maxPdfPages: MAX_PDF_PAGES };
const DOCX_LIMITS = { ...PDF_LIMITS, format: "docx" as const };

const TEXT_A = "1. Fire Safety\nKeep exits clear at all times.\n\n2. Evacuation\nLeave by the nearest safe exit.";
const TEXT_B = "1. Hazard Reporting\nReport every hazard to a supervisor before the end of the shift.";

function pdfResult(text = TEXT_A, pageCount = 1): DocumentExtractionResult {
  return buildExtractionResult({ format: "pdf", text, pageCount, hints: { pages: [{ page: 1, start: 0, end: text.length }, ...Array.from({ length: pageCount - 1 }, (_, i) => ({ page: i + 2, start: text.length, end: text.length }))] } });
}
function docxResult(text = TEXT_B): DocumentExtractionResult {
  return buildExtractionResult({ format: "docx", text, pageCount: null, hints: { blocks: [{ kind: "paragraph", start: 0, end: text.length }] } });
}
const withStructure = (result: DocumentExtractionResult, change: (s: DocumentStructure) => DocumentStructure): DocumentExtractionResult =>
  ({ ...result, structure: change(JSON.parse(JSON.stringify(result.structure)) as DocumentStructure) });

// ---------------------------------------------------------------------------------------------
// In-memory database
// ---------------------------------------------------------------------------------------------

type DocumentRow = { id: string; company_id: string; policy_id: string; processing_status: string; extracted_text: string | null;
  extraction_version: number | null; text_sha256: string | null; parser_versions: unknown; page_count: number | null };
type StructureRow = Record<string, unknown> & { policy_document_id: string; company_id: string; text_sha256: string };
type Fault = { op: "update_ready" | "update_any" | "delete_structures" | "select_document" | "upsert_structure"; result?: { data: unknown; error: unknown } };

function fakeDatabase() {
  const documents = new Map<string, DocumentRow>();
  const structures = new Map<string, StructureRow>();
  const log: string[] = [];
  const tables: string[] = [];
  const faults: Fault[] = [];
  const takeFault = (op: Fault["op"]) => {
    const index = faults.findIndex((fault) => fault.op === op);
    return index === -1 ? null : faults.splice(index, 1)[0];
  };
  const fkError = { code: "23503", message: "insert or update violates foreign key constraint \"policy_document_structures_document_fkey\"" };

  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => {
    tables.push(String(table));
    if (table === "policy_documents") {
      return {
        update: (values: Partial<DocumentRow>) => ({
          eq: (_column: string, id: string) => ({
            select: async () => {
              const ready = values.processing_status === "ready";
              log.push(`update:${values.processing_status}`);
              const fault = (ready && takeFault("update_ready")) || takeFault("update_any");
              if (fault) return fault.result ?? { data: null, error: { message: "synthetic update error" } };
              const row = documents.get(id);
              if (!row) return { data: [], error: null };
              const next = { ...row, ...values };
              // Migration 030: the hash trigger and the ON UPDATE NO ACTION foreign key.
              if (next.text_sha256 !== null && next.text_sha256 !== sha(next.extracted_text ?? "")) return { data: null, error: { message: "policy_document_text_sha256_mismatch" } };
              const structure = structures.get(id);
              if (structure && structure.text_sha256 !== next.text_sha256) return { data: null, error: fkError };
              documents.set(id, next);
              return { data: [{ id }], error: null };
            },
          }),
        }),
        select: () => ({
          eq: async (_column: string, id: string) => {
            log.push("select:document");
            const fault = takeFault("select_document");
            if (fault) return fault.result ?? { data: null, error: { message: "synthetic read error" } };
            const row = documents.get(id);
            return { data: row ? [{ id: row.id, company_id: row.company_id, text_sha256: row.text_sha256, extraction_version: row.extraction_version }] : [], error: null };
          },
        }),
      };
    }
    if (table === "policy_document_structures") {
      return {
        delete: () => ({
          eq: (_column: string, id: string) => ({
            neq: async (_hashColumn: string, hash: string) => {
              log.push("delete:stale");
              const fault = takeFault("delete_structures");
              if (fault) return fault.result ?? { data: null, error: { code: "XX000", message: "synthetic delete error" } };
              const row = structures.get(id);
              if (row && row.text_sha256 !== hash) structures.delete(id);
              return { data: null, error: null };
            },
          }),
        }),
        upsert: (row: StructureRow, options: { onConflict: string }) => ({
          select: async () => {
            log.push("upsert:structure");
            expect(options).toEqual({ onConflict: "policy_document_id" });
            const fault = takeFault("upsert_structure");
            if (fault) return fault.result ?? { data: null, error: { code: "XX000", message: "synthetic upsert error" } };
            const document = documents.get(row.policy_document_id);
            if (!document || document.company_id !== row.company_id || document.text_sha256 !== row.text_sha256) return { data: null, error: fkError };
            structures.set(row.policy_document_id, { ...row });
            return { data: [{ policy_document_id: row.policy_document_id }], error: null };
          },
        }),
      };
    }
    throw new Error(`unexpected table ${String(table)}`);
  });

  const addDocument = (id: string, overrides: Partial<DocumentRow> = {}) => documents.set(id, {
    id, company_id: "company-a", policy_id: "policy-a", processing_status: "queued", extracted_text: null,
    extraction_version: null, text_sha256: null, parser_versions: null, page_count: null, ...overrides,
  });
  const saveText = (id: string, result: DocumentExtractionResult) => {
    const row = documents.get(id)!;
    documents.set(id, { ...row, extracted_text: result.text, extraction_version: 2, text_sha256: result.textSha256, parser_versions: result.parserVersions, page_count: result.pageCount, processing_status: "ready" });
  };
  return { documents, structures, log, tables, faults, addDocument, saveText };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPages.current = [];
  mockPages.fail = false;
  (supabaseAdmin.storage.from as unknown as jest.Mock).mockReturnValue({ remove: jest.fn(), download: jest.fn() });
});

// ---------------------------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------------------------

describe("prepareExtractionMetadata", () => {
  it("returns exactly the policy_documents values for a valid PDF and DOCX result", () => {
    expect(prepareExtractionMetadata(pdfResult(TEXT_A, 3), PDF_LIMITS)).toEqual({
      extracted_text: TEXT_A, extraction_version: 2, text_sha256: sha(TEXT_A),
      parser_versions: { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" }, page_count: 3,
    });
    expect(prepareExtractionMetadata(docxResult(), DOCX_LIMITS)).toEqual({
      extracted_text: TEXT_B, extraction_version: 2, text_sha256: sha(TEXT_B), parser_versions: { mammoth: "1.12.1" }, page_count: null,
    });
  });

  const code = (result: DocumentExtractionResult, limits: typeof PDF_LIMITS | typeof DOCX_LIMITS = PDF_LIMITS) => {
    try {
      prepareExtractionMetadata(result, limits);
      return "accepted";
    } catch (error) {
      expect(error).toBeInstanceOf(ExtractionMetadataError);
      expect((error as Error).message).not.toContain(result.text?.slice?.(0, 12) || "\u0000");
      return (error as ExtractionMetadataError).code;
    }
  };

  it("rejects a wrong or malformed SHA-256", () => {
    expect(code({ ...pdfResult(), textSha256: sha(TEXT_B) })).toBe("text_sha256_mismatch");
    expect(code({ ...pdfResult(), textSha256: sha(TEXT_A).toUpperCase() })).toBe("invalid_text_sha256");
    expect(code({ ...pdfResult(), text: `${TEXT_A} ` })).toBe("text_sha256_mismatch");
  });

  it("rejects an extraction version other than 2 and a format that does not match the file", () => {
    expect(code({ ...pdfResult(), extractionVersion: 1 as unknown as 2 })).toBe("invalid_extraction_version");
    expect(code(pdfResult(), DOCX_LIMITS)).toBe("invalid_format");
  });

  it("rejects invalid parser metadata", () => {
    for (const parserVersions of [[], {}, { "pdf-parse": "2.4.5" }, { "pdf-parse": "2.4.5", "pdfjs-dist": "9.9.9" },
      { "pdf-parse": "2.4.5", "pdfjs-dist": 5 }, { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296", extra: "1" }, null, "pdf-parse"]) {
      expect(code({ ...pdfResult(), parserVersions: parserVersions as unknown as Record<string, string> })).toBe("invalid_parser_versions");
    }
    expect(code({ ...pdfResult(), parserVersions: new Map() as unknown as Record<string, string> })).toBe("invalid_parser_versions");
  });

  it("enforces page-count semantics: PDF 1..500, DOCX null", () => {
    for (const pageCount of [null, 0, -1, 1.5, MAX_PDF_PAGES + 1]) {
      expect(code({ ...pdfResult(), pageCount: pageCount as number })).toBe("invalid_page_count");
    }
    expect(code({ ...docxResult(), pageCount: 1 }, DOCX_LIMITS)).toBe("invalid_page_count");
    expect(code(pdfResult(TEXT_A, MAX_PDF_PAGES))).toBe("accepted");
  });

  it("rejects empty or over-long text", () => {
    expect(code({ ...pdfResult(), text: "   ", textSha256: sha("   ") })).toBe("invalid_text");
    expect(code(pdfResult(), { ...PDF_LIMITS, maxTextLength: TEXT_A.length - 1 })).toBe("text_too_long");
  });
});

describe("prepareStructureRecord", () => {
  it("returns a ready record with the canonical structure hash over the exact JSON that is sent", () => {
    const result = pdfResult();
    const record = prepareStructureRecord(result);
    expect(record).toEqual({ structure_status: "ready", structure: result.structure, structure_sha256: hashDocumentStructure(result.structure!), failure_code: null });
    expect(record.structure_sha256).toMatch(/^[0-9a-f]{64}$/);
    // JSONB reorders keys; the canonical hash does not depend on key order.
    const reordered = Object.fromEntries(Object.entries(record.structure!).reverse()) as unknown as DocumentStructure;
    expect(hashDocumentStructure(reordered)).toBe(record.structure_sha256);
  });

  const invalid: Array<[string, DocumentExtractionResult]> = [
    ["an element range the G2a validator rejects", withStructure(pdfResult(), (s) => ({ ...s, elements: s.elements.map((e, i) => (i === 0 ? { ...e, end: e.end + 1 } : e)) }))],
    ["structure version 2", withStructure(pdfResult(), (s) => ({ ...s, structureVersion: 2 as unknown as 1 }))],
    ["a structure bound to other text", withStructure(pdfResult(), (s) => ({ ...s, textSha256: sha(TEXT_B) }))],
    ["a structure of another extraction version", withStructure(pdfResult(), (s) => ({ ...s, extractionVersion: 1 }))],
    ["a structure of another format", withStructure(pdfResult(), (s) => ({ ...s, format: "docx" }))],
    ["non-empty hintIssues", withStructure(pdfResult(), (s) => ({ ...s, hintIssues: [{ hint: "pages", code: "invalid_page_hints", message: "x" }] }))],
    ["a page beyond the verified page count", withStructure(pdfResult(), (s) => ({ ...s, elements: s.elements.map((e) => ({ ...e, pageStart: e.pageStart === null ? null : 2, pageEnd: e.pageEnd === null ? null : 2 })) }))],
    ["DOCX elements with pages", withStructure(docxResult(), (s) => ({ ...s, elements: s.elements.map((e) => ({ ...e, pageStart: 1, pageEnd: 1 })) }))],
    ["a value JSON cannot represent", withStructure(pdfResult(), (s) => ({ ...s, extra: undefined } as unknown as DocumentStructure))],
    ["a missing structure", { ...pdfResult(), structure: null }],
  ];
  it.each(invalid)("stores %s as failed, never as ready", (_label, result) => {
    expect(prepareStructureRecord(result)).toEqual({ structure_status: "failed", structure: null, structure_sha256: null, failure_code: STRUCTURE_PERSISTENCE_CODES.invalidStructure });
  });

  it("keeps a G2b structure failure as failed with its code, with no plain-text fallback", () => {
    const words = Array.from({ length: 20_001 }, () => "fire").join(" ");
    const failed = buildExtractionResult({ format: "pdf", text: words, pageCount: 1, hints: { pages: [{ page: 1, start: 0, end: words.length }] } });
    expect(failed.structureStatus).toBe("failed");
    expect(prepareStructureRecord(failed)).toEqual({ structure_status: "failed", structure: null, structure_sha256: null, failure_code: "signal_limit_exceeded" });
    // A "failed" result that still carries a structure is not promoted to ready either.
    expect(prepareStructureRecord({ ...pdfResult(), structureStatus: "failed", structureFailure: { code: "invalid_block_hints", message: "x" } }))
      .toEqual({ structure_status: "failed", structure: null, structure_sha256: null, failure_code: "invalid_block_hints" });
  });

  it("stores only a safe failure code, never a message", () => {
    const record = prepareStructureRecord({ ...pdfResult(), structureStatus: "failed", structure: null, structureFailure: { code: "Not A Code", message: `secret ${TEXT_A}` } });
    expect(record).toEqual({ structure_status: "failed", structure: null, structure_sha256: null, failure_code: "structure_error" });
    expect(JSON.stringify(record)).not.toContain("secret");
  });
});

// ---------------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------------

describe("persistDocumentStructure", () => {
  it("writes every required column of a ready row, with the company taken from the document row", async () => {
    const db = fakeDatabase();
    const result = pdfResult();
    db.addDocument("doc-1", { company_id: "company-verified" });
    db.saveText("doc-1", result);

    await expect(persistDocumentStructure({ policyDocumentId: "doc-1", extraction: result })).resolves.toEqual({ status: "persisted", structureStatus: "ready", failureCode: null });
    expect(db.structures.get("doc-1")).toEqual({
      policy_document_id: "doc-1", company_id: "company-verified", text_sha256: sha(TEXT_A), extraction_version: 2, structure_version: 1,
      structure_status: "ready", structure: result.structure, structure_sha256: hashDocumentStructure(result.structure!), failure_code: null,
    });
    expect(db.log).toEqual(["select:document", "upsert:structure"]);
  });

  it("writes a failed row with only a safe code", async () => {
    const db = fakeDatabase();
    const failed = { ...pdfResult(), structureStatus: "failed" as const, structure: null, structureFailure: { code: "element_limit_exceeded", message: "More than 50000 structural elements." } };
    db.addDocument("doc-1");
    db.saveText("doc-1", failed);
    await expect(persistDocumentStructure({ policyDocumentId: "doc-1", extraction: failed })).resolves.toEqual({ status: "persisted", structureStatus: "failed", failureCode: "element_limit_exceeded" });
    expect(db.structures.get("doc-1")).toMatchObject({ structure_status: "failed", structure: null, structure_sha256: null, failure_code: "element_limit_exceeded" });
    expect(Object.keys(db.structures.get("doc-1")!)).not.toContain("message");
  });

  it("is idempotent: repeating the write keeps one identical row", async () => {
    const db = fakeDatabase();
    const result = pdfResult();
    db.addDocument("doc-1");
    db.saveText("doc-1", result);
    await persistDocumentStructure({ policyDocumentId: "doc-1", extraction: result });
    const first = structuredClone(db.structures.get("doc-1"));
    await persistDocumentStructure({ policyDocumentId: "doc-1", extraction: result });
    expect(db.structures.size).toBe(1);
    expect(db.structures.get("doc-1")).toEqual(first);
  });

  it("repairs a failed or missing row when called again", async () => {
    const db = fakeDatabase();
    const result = pdfResult();
    db.addDocument("doc-1");
    db.saveText("doc-1", result);
    db.faults.push({ op: "upsert_structure" });
    await expect(persistDocumentStructure({ policyDocumentId: "doc-1", extraction: result })).resolves.toEqual({ status: "not_persisted", code: "structure_write_failed" });
    expect(db.structures.size).toBe(0);
    await expect(persistDocumentStructure({ policyDocumentId: "doc-1", extraction: result })).resolves.toMatchObject({ status: "persisted", structureStatus: "ready" });

    // A stored "failed" row is replaced by a ready one on retry.
    await persistDocumentStructure({ policyDocumentId: "doc-1", extraction: { ...result, structureStatus: "failed", structure: null, structureFailure: { code: "structure_error", message: "x" } } });
    expect(db.structures.get("doc-1")).toMatchObject({ structure_status: "failed" });
    await persistDocumentStructure({ policyDocumentId: "doc-1", extraction: result });
    expect(db.structures.get("doc-1")).toMatchObject({ structure_status: "ready", failure_code: null });
  });

  it.each([
    ["no row", { data: [], error: null }],
    ["two rows", { data: [{ policy_document_id: "doc-1" }, { policy_document_id: "doc-1" }], error: null }],
    ["another row", { data: [{ policy_document_id: "doc-2" }], error: null }],
  ])("requires exactly one written row (%s)", async (_label, faultResult) => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    db.saveText("doc-1", pdfResult());
    db.faults.push({ op: "upsert_structure", result: faultResult });
    await expect(persistDocumentStructure({ policyDocumentId: "doc-1", extraction: pdfResult() })).resolves.toEqual({ status: "not_persisted", code: "structure_write_unconfirmed" });
  });

  it("writes nothing when the document is missing or holds different text", async () => {
    const db = fakeDatabase();
    await expect(persistDocumentStructure({ policyDocumentId: "missing", extraction: pdfResult() })).resolves.toEqual({ status: "not_persisted", code: "document_not_found" });
    db.addDocument("legacy", { extracted_text: TEXT_A, processing_status: "ready" });
    await expect(persistDocumentStructure({ policyDocumentId: "legacy", extraction: pdfResult() })).resolves.toEqual({ status: "not_persisted", code: "document_text_mismatch" });
    db.addDocument("other-text");
    db.saveText("other-text", pdfResult(TEXT_B));
    await expect(persistDocumentStructure({ policyDocumentId: "other-text", extraction: pdfResult() })).resolves.toEqual({ status: "not_persisted", code: "document_text_mismatch" });
    expect(db.log.filter((step) => step === "upsert:structure")).toEqual([]);
    expect(db.structures.size).toBe(0);
  });

  it("reports failures by code only, with no document content", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    db.saveText("doc-1", pdfResult());
    db.faults.push({ op: "upsert_structure", result: { data: null, error: { code: "XX000", message: `contains ${TEXT_A}` } } });
    await persistDocumentStructure({ policyDocumentId: "doc-1", extraction: pdfResult() });
    expect(reportServerError).toHaveBeenCalledTimes(1);
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), {
      component: "document_processing", operation: "persist_document_structure", failure_scope: "structure_persistence", file_type: "pdf", error_code: "structure_write_failed",
    });
    expect(JSON.stringify((reportServerError as jest.Mock).mock.calls)).not.toContain("Fire Safety");
    expect(((reportServerError as jest.Mock).mock.calls[0][0] as Error).message).not.toContain("Fire Safety");
  });

  it("never throws, even if the client itself throws", async () => {
    (supabaseAdmin.from as unknown as jest.Mock).mockImplementation(() => { throw new Error("client exploded"); });
    await expect(persistDocumentStructure({ policyDocumentId: "doc-1", extraction: pdfResult() })).resolves.toEqual({ status: "not_persisted", code: "structure_write_failed" });
  });
});

describe("removeStaleDocumentStructure", () => {
  it("removes a row for other text and keeps a row for the same text", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    db.saveText("doc-1", pdfResult());
    await persistDocumentStructure({ policyDocumentId: "doc-1", extraction: pdfResult() });
    await removeStaleDocumentStructure("doc-1", sha(TEXT_A));
    expect(db.structures.has("doc-1")).toBe(true);
    await removeStaleDocumentStructure("doc-1", sha(TEXT_B));
    expect(db.structures.has("doc-1")).toBe(false);
  });

  it("throws on a database error", async () => {
    const db = fakeDatabase();
    db.faults.push({ op: "delete_structures" });
    await expect(removeStaleDocumentStructure("doc-1", sha(TEXT_A))).rejects.toThrow("Failed to remove a stale document structure (XX000).");
  });
});

// ---------------------------------------------------------------------------------------------
// Page provenance (G2c-6 regression)
// ---------------------------------------------------------------------------------------------

// The exact per-page text pdf-parse returned for the G2c-6 four-page fixture (page 2 is blank).
const BOUNDARY_PAGES = [
  "G2c6 Synthetic Fire Safety Procedure\n1. Scope\nThis synthetic procedure applies to all staff at the G2c6 test site.\nA line of genuine document text that looks like a page marker follows.\n-- 2 of 9 --",
  "",
  "2. Hazard Controls\nHot work requires a permit from the supervisor.\nBlocked exits must be cleared immediately.",
  "3. Incident Reporting\nReport every incident to a supervisor before the end of the shift.",
];

/** A real G2b + G2a result for per-page texts, exactly as extractPdf builds it. */
function realPdfResult(pages: string[]): DocumentExtractionResult {
  const { text, pageSpans } = buildPdfCanonicalText(pages.map((pageText, i) => ({ num: i + 1, text: pageText })), pages.length);
  return buildExtractionResult({ format: "pdf", text, pageCount: pages.length, hints: { pages: pageSpans } });
}
const sectionPages = (result: DocumentExtractionResult) => result.structure!.sections.map((s) => [s.start, s.end, s.pageStart, s.pageEnd]);
const withSection = (result: DocumentExtractionResult, ordinal: number, pageStart: unknown, pageEnd: unknown) =>
  withStructure(result, (s) => ({ ...s, sections: s.sections.map((x) => (x.ordinal === ordinal ? { ...x, pageStart, pageEnd } as typeof x : x)) }));
const withElement = (result: DocumentExtractionResult, ordinal: number, pageStart: unknown, pageEnd: unknown) =>
  withStructure(result, (s) => ({ ...s, elements: s.elements.map((x) => (x.ordinal === ordinal ? { ...x, pageStart, pageEnd } as typeof x : x)) }));
const FAILED_INVALID = { structure_status: "failed", structure: null, structure_sha256: null, failure_code: STRUCTURE_PERSISTENCE_CODES.invalidStructure };

describe("page provenance of PDF structures (G2c-6 regression)", () => {
  it("reproduces the real four-page boundary sections: [37, 200) pages 1..null and [200, 311) pages 3..null", () => {
    const result = realPdfResult(BOUNDARY_PAGES);
    expect(result.structureStatus).toBe("ready");
    expect(result.pageCount).toBe(4);
    expect(sectionPages(result)).toEqual([[0, 37, 1, 1], [37, 200, 1, null], [200, 311, 3, null], [311, 399, 4, 4]]);
  });

  it("stores the real boundary structure as ready (the old rule stored it as failed)", () => {
    const result = realPdfResult(BOUNDARY_PAGES);
    expect(prepareStructureRecord(result)).toEqual({
      structure_status: "ready", structure: result.structure, structure_sha256: hashDocumentStructure(result.structure!), failure_code: null,
    });
  });

  it("keeps G2a's provenance exactly: set values, independent nulls and both-null separators between pages", () => {
    const result = realPdfResult(BOUNDARY_PAGES);
    const record = prepareStructureRecord(result);
    const elements = record.structure!.elements;
    const text = result.text;
    const pageOf = (fragment: string) => elements.find((e) => e.type !== "separator" && text.slice(e.start, e.end).includes(fragment));
    expect(pageOf("2. Hazard Controls")).toMatchObject({ pageStart: 3, pageEnd: 3 });
    expect(pageOf("-- 2 of 9 --")).toMatchObject({ pageStart: 1, pageEnd: 1 });
    // The separators between pages 1 and 3, and 3 and 4, lie outside every page.
    expect(elements.filter((e) => e.type === "separator" && e.pageStart === null && e.pageEnd === null).map((e) => [e.start, e.end])).toEqual([[198, 200], [309, 311]]);
    expect(record.structure!.sections.map((s) => [s.pageStart, s.pageEnd])).toEqual([[1, 1], [1, null], [3, null], [4, 4]]);
  });

  it("accepts every independently nullable combination: set..null, null..set, null..null and set..set", () => {
    const result = realPdfResult(BOUNDARY_PAGES);
    for (const [pageStart, pageEnd] of [[1, null], [null, 3], [null, null], [1, 4], [2, 2]]) {
      expect(prepareStructureRecord(withSection(result, 1, pageStart, pageEnd)).structure_status).toBe("ready");
      expect(prepareStructureRecord(withElement(result, 0, pageStart, pageEnd)).structure_status).toBe("ready");
    }
  });

  it.each([
    ["a non-integer page", 1.5, null],
    ["a non-integer end page", 1, 2.5],
    ["a page given as a string", "1", null],
    ["page 0", 0, null],
    ["a negative end page", null, -1],
    ["a page beyond the verified page count", 5, null],
    ["an end page beyond the verified page count", 1, 5],
    ["a start page after the end page", 3, 1],
  ])("refuses %s (sections and elements)", (_label, pageStart, pageEnd) => {
    const result = realPdfResult(BOUNDARY_PAGES);
    expect(prepareStructureRecord(withSection(result, 1, pageStart, pageEnd))).toEqual(FAILED_INVALID);
    expect(prepareStructureRecord(withElement(result, 0, pageStart, pageEnd))).toEqual(FAILED_INVALID);
  });

  it("keeps DOCX provenance null: accepted when null, refused when any page is set", () => {
    const docx = docxResult();
    expect(prepareStructureRecord(docx).structure_status).toBe("ready");
    expect(prepareStructureRecord(withSection(docx, docx.structure!.sections[0].ordinal, null, 1))).toEqual(FAILED_INVALID);
    expect(prepareStructureRecord(withElement(docx, 0, 1, null))).toEqual(FAILED_INVALID);
  });

  it("persists the real boundary structure as ready through extractAndPersistDocumentText", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-boundary");
    mockPages.current = BOUNDARY_PAGES.map((text, i) => ({ num: i + 1, text }));
    const outcome = await extractAndPersistDocumentText({
      policyDocumentId: "doc-boundary", storagePath: "company-a/policy-a/boundary.pdf", fileType: "application/pdf", fileBytes: new Uint8Array(buildSyntheticPdf(4)),
    });
    expect(outcome.structurePersistence).toEqual({ status: "persisted", structureStatus: "ready", failureCode: null });
    expect(db.documents.get("doc-boundary")).toMatchObject({ processing_status: "ready", page_count: 4 });
    expect(db.structures.get("doc-boundary")).toMatchObject({ structure_status: "ready", failure_code: null, structure_sha256: hashDocumentStructure(outcome.extraction.structure!) });
  });
});

// ---------------------------------------------------------------------------------------------
// Orchestration: extractAndPersistDocumentText with the real persistence module
// ---------------------------------------------------------------------------------------------

describe("extractAndPersistDocumentText persistence sequence", () => {
  const extract = (id: string, pages: string[]) => {
    mockPages.current = pages.map((text, i) => ({ num: i + 1, text }));
    return extractAndPersistDocumentText({
      policyDocumentId: id, storagePath: "company-a/policy-a/p.pdf", fileType: "application/pdf", fileBytes: new Uint8Array(buildSyntheticPdf(pages.length)),
    });
  };

  it("saves the text with all metadata, then the structure, in that order", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    const outcome = await extract("doc-1", [TEXT_A, ""]);

    expect(db.log).toEqual(["update:extracting", "delete:stale", "update:ready", "select:document", "upsert:structure"]);
    expect(db.documents.get("doc-1")).toMatchObject({
      processing_status: "ready", extracted_text: TEXT_A, extraction_version: 2, text_sha256: sha(TEXT_A),
      parser_versions: { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" }, page_count: 2,
    });
    expect(db.structures.get("doc-1")).toMatchObject({ company_id: "company-a", text_sha256: sha(TEXT_A), structure_status: "ready", structure_sha256: hashDocumentStructure(outcome.extraction.structure!) });
    expect(outcome.structurePersistence).toEqual({ status: "persisted", structureStatus: "ready", failureCode: null });
    // Only the two document tables are touched: no AI generation job, no Storage cleanup.
    expect([...new Set(db.tables)].sort()).toEqual(["policy_document_structures", "policy_documents"]);
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
  });

  it("stops before the structure when the text update fails, and marks the document failed", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    db.faults.push({ op: "update_ready" });
    await expect(extract("doc-1", [TEXT_A])).rejects.toThrow();
    expect(db.log).toEqual(["update:extracting", "delete:stale", "update:ready", "update:failed"]);
    expect(db.structures.size).toBe(0);
    expect(db.documents.get("doc-1")).toMatchObject({ processing_status: "failed", extracted_text: null, text_sha256: null });
  });

  it("does not write the text when a stale structure cannot be removed", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    db.faults.push({ op: "delete_structures" });
    await expect(extract("doc-1", [TEXT_A])).rejects.toThrow("Failed to remove a stale document structure");
    expect(db.log).toEqual(["update:extracting", "delete:stale", "update:failed"]);
    expect(db.documents.get("doc-1")).toMatchObject({ processing_status: "failed", extracted_text: null });
  });

  it("keeps the extraction ready when only the structure write fails, and reports it safely", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    db.faults.push({ op: "upsert_structure" });
    const outcome = await extract("doc-1", [TEXT_A]);
    expect(outcome.structurePersistence).toEqual({ status: "not_persisted", code: "structure_write_failed" });
    expect(db.documents.get("doc-1")).toMatchObject({ processing_status: "ready", extracted_text: TEXT_A, text_sha256: sha(TEXT_A), extraction_version: 2 });
    expect(db.structures.size).toBe(0);
    expect(db.log.at(-1)).toBe("upsert:structure");
    expect(db.log).not.toContain("update:failed");
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ failure_scope: "structure_persistence", error_code: "structure_write_failed" }));
    expect(JSON.stringify((reportServerError as jest.Mock).mock.calls)).not.toContain("Fire Safety");

    // The missing row is repaired by writing it again for the saved text.
    await expect(persistDocumentStructure({ policyDocumentId: "doc-1", extraction: outcome.extraction })).resolves.toMatchObject({ status: "persisted" });
    expect(db.structures.get("doc-1")).toMatchObject({ structure_status: "ready", text_sha256: sha(TEXT_A) });
  });

  it("stores a failed structure without failing the extraction (no plain-text fallback)", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    const words = Array.from({ length: 20_001 }, () => "fire").join(" ");
    const outcome = await extract("doc-1", [words]);
    expect(db.documents.get("doc-1")).toMatchObject({ processing_status: "ready", text_sha256: sha(words) });
    expect(db.structures.get("doc-1")).toMatchObject({ structure_status: "failed", structure: null, structure_sha256: null, failure_code: "signal_limit_exceeded" });
    expect(outcome.structurePersistence).toEqual({ status: "persisted", structureStatus: "failed", failureCode: "signal_limit_exceeded" });
  });

  it("re-extracting the same text keeps exactly one structure row", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    await extract("doc-1", [TEXT_A]);
    const first = structuredClone(db.structures.get("doc-1"));
    await extract("doc-1", [TEXT_A]);
    expect(db.structures.size).toBe(1);
    expect(db.structures.get("doc-1")).toEqual(first);
  });

  it("never keeps the structure of earlier text: changed text replaces it", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    await extract("doc-1", [TEXT_A]);
    await extract("doc-1", [TEXT_B]);
    expect(db.documents.get("doc-1")).toMatchObject({ extracted_text: TEXT_B, text_sha256: sha(TEXT_B) });
    expect(db.structures.get("doc-1")).toMatchObject({ text_sha256: sha(TEXT_B), structure_status: "ready" });
    expect(db.structures.get("doc-1")!.structure).toMatchObject({ textSha256: sha(TEXT_B) });
  });

  it("writes no structure when extraction itself fails, and leaves an existing structure alone", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    await extract("doc-1", [TEXT_A]);
    const existing = structuredClone(db.structures.get("doc-1"));
    db.log.length = 0;
    mockPages.fail = true;
    await expect(extract("doc-1", [TEXT_A])).rejects.toThrow("synthetic parser failure");
    expect(db.log).toEqual(["update:extracting", "update:failed"]);
    expect(db.structures.get("doc-1")).toEqual(existing);
  });

  it("does not log document content during a structure failure in development", async () => {
    const db = fakeDatabase();
    db.addDocument("doc-1");
    db.faults.push({ op: "upsert_structure" });
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await extract("doc-1", [TEXT_A]);
      expect(JSON.stringify(errors.mock.calls)).not.toContain("Fire Safety");
    } finally {
      errors.mockRestore();
    }
  });
});
