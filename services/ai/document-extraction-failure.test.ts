import { beforeEach, describe, expect, it, jest } from "@jest/globals";

// Phase 8, Task 1: failure codes of text extraction and their audit event. The real extraction service,
// stored-file validation and mammoth run; pdf-parse is mocked as in the other extraction suites (pdf.js
// cannot load in Jest). No database, Storage or network.

jest.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: jest.fn(), storage: { from: jest.fn() } } }));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("@/services/ai/document-structure-persistence.service", () => ({
  ...jest.requireActual<typeof import("@/services/ai/document-structure-persistence.service")>("@/services/ai/document-structure-persistence.service"),
  removeStaleDocumentStructure: jest.fn(async () => undefined),
  persistDocumentStructure: jest.fn(async () => ({ status: "persisted", structureStatus: "ready", failureCode: null })),
}));
jest.mock("pdfjs-dist/legacy/build/pdf.worker.mjs", () => {
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: {} };
  return { WorkerMessageHandler: {} };
});
const mockPdf = { text: "", fail: false };
jest.mock("pdf-parse", () => ({
  PDFParse: jest.fn().mockImplementation(() => ({
    getInfo: jest.fn(async () => ({ total: 1 })),
    getText: jest.fn(async () => {
      if (mockPdf.fail) throw new Error("synthetic parser detail");
      return { total: 1, pages: [{ num: 1, text: mockPdf.text }], text: mockPdf.text };
    }),
    destroy: jest.fn(async () => undefined),
  })),
}));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import {
  DOCUMENT_EXTRACTION_FAILURE_CODES,
  DOCUMENT_EXTRACTION_FAILURE_MESSAGES,
  DocumentExtractionError,
  isDocumentExtractionFailureCode,
} from "@/lib/uploads/document-extraction-failure";
import { buildSyntheticPdf } from "@/test/fixtures/synthetic-pdf";
import { extractAndPersistDocumentText, MAX_EXTRACTED_TEXT_LENGTH, MAX_PDF_PAGES } from "./document-analysis.service";
import { recordExtractionFailure } from "./document-extraction-audit.service";

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const OK = { data: [{ id: "doc-1" }], error: null };
const DB_ERROR = { data: null, error: { message: "synthetic database error" } };

/** Scripts the result of each status update in order; reads return the given document row. */
function database(results: unknown[] = [], documentRow: Record<string, unknown> | null = null) {
  const statuses: unknown[] = [];
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => {
    const rows = table === "policies" ? [{ id: "policy-1", company_id: "company-1" }] : documentRow ? [documentRow] : [];
    const read = { eq: () => read, then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve) };
    return {
      select: () => read,
      update: (values: { processing_status: string }) => ({
        eq: () => ({
          select: async () => {
            statuses.push(values.processing_status);
            return results[statuses.length - 1] ?? OK;
          },
        }),
      }),
    };
  });
  return statuses;
}

async function failure(input: { fileType?: string; fileBytes?: Uint8Array }): Promise<DocumentExtractionError> {
  const error = await extractAndPersistDocumentText({
    policyDocumentId: "doc-1", storagePath: "company-1/policy-1/policy.pdf", fileType: PDF, ...input,
  }).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DocumentExtractionError);
  return error as DocumentExtractionError;
}

const onePage = () => new Uint8Array(buildSyntheticPdf(1));

beforeEach(() => {
  jest.clearAllMocks();
  mockPdf.text = "Synthetic policy text that is long enough to be accepted.";
  mockPdf.fail = false;
});

describe("extraction failure codes", () => {
  it("reports a document without usable text (for example a scan) as no_text", async () => {
    mockPdf.text = "   ";
    const statuses = database();
    expect(await failure({ fileBytes: onePage() })).toMatchObject({ code: "no_text", markedFailed: true });
    expect(statuses).toEqual(["extracting", "failed"]);
  });

  it("reports a PDF the parser cannot read, and bytes that are not a PDF, as unreadable", async () => {
    database();
    mockPdf.fail = true;
    expect(await failure({ fileBytes: onePage() })).toMatchObject({ code: "unreadable", markedFailed: true });
    expect(await failure({ fileBytes: new TextEncoder().encode("%PDF-1.7\nnot really") })).toMatchObject({ code: "unreadable" });
  });

  it("reports a corrupted DOCX (real parser) as unreadable", async () => {
    database();
    expect(await failure({ fileType: DOCX, fileBytes: new TextEncoder().encode("not a zip") })).toMatchObject({ code: "unreadable" });
  });

  it("reports the page and text limits", async () => {
    database();
    expect(await failure({ fileBytes: new Uint8Array(buildSyntheticPdf(MAX_PDF_PAGES + 1)) })).toMatchObject({ code: "too_many_pages" });
    mockPdf.text = "a".repeat(MAX_EXTRACTED_TEXT_LENGTH + 1);
    expect(await failure({ fileBytes: onePage() })).toMatchObject({ code: "text_too_long" });
  });

  it("reports an unsupported type", async () => {
    database();
    expect(await failure({ fileType: "text/plain", fileBytes: new TextEncoder().encode("hello") })).toMatchObject({ code: "unsupported_type" });
  });

  it("does not blame the document when saving the result fails", async () => {
    const statuses = database([OK, DB_ERROR, OK]);
    expect(await failure({ fileBytes: onePage() })).toMatchObject({ code: "processing_error", markedFailed: true });
    expect(statuses).toEqual(["extracting", "ready", "failed"]);
  });

  it("says when the failed status itself was not saved", async () => {
    mockPdf.fail = true;
    database([OK, DB_ERROR]);
    expect(await failure({ fileBytes: onePage() })).toMatchObject({ code: "unreadable", markedFailed: false });
    database([DB_ERROR]);
    expect(await failure({ fileBytes: onePage() })).toMatchObject({ code: "processing_error", markedFailed: false });
  });

  it("separates a missing stored file from one that fails its checks", async () => {
    const row = { id: "doc-1", company_id: "company-1", policy_id: "policy-1", storage_path: "company-1/policy-1/policy.pdf", file_name: "policy.pdf", file_type: PDF, file_size: 5 };
    const storage = (bytes: Uint8Array | null) => (supabaseAdmin.storage.from as unknown as jest.Mock).mockReturnValue({
      download: () => ({ asStream: async () => (bytes
        ? { data: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } }), error: null }
        : { data: null, error: { message: "Object not found" } }) }),
    });
    database([], row);
    storage(null);
    expect(await failure({})).toMatchObject({ code: "storage_unavailable" });
    storage(new TextEncoder().encode("hello"));
    expect(await failure({})).toMatchObject({ code: "stored_file_invalid" });
  });
});

describe("failure messages", () => {
  it("has a fixed message for every code, matching the real limits", () => {
    expect(Object.keys(DOCUMENT_EXTRACTION_FAILURE_MESSAGES).sort()).toEqual([...DOCUMENT_EXTRACTION_FAILURE_CODES].sort());
    expect(DOCUMENT_EXTRACTION_FAILURE_MESSAGES.too_many_pages).toContain(String(MAX_PDF_PAGES));
    expect(DOCUMENT_EXTRACTION_FAILURE_MESSAGES.text_too_long).toContain(MAX_EXTRACTED_TEXT_LENGTH.toLocaleString("en-US"));
  });

  it.each([undefined, null, 3, "", "toString", "NO_TEXT"])("does not accept %p as a code", (value) => {
    expect(isDocumentExtractionFailureCode(value)).toBe(false);
  });
});

describe("recordExtractionFailure", () => {
  const context = { policyDocumentId: "doc-1", policyId: "policy-1", companyId: "company-1", userId: "admin-1", trigger: "upload" as const };
  const audit = (result: unknown) => {
    const insert = jest.fn(async () => result);
    (supabaseAdmin.from as unknown as jest.Mock).mockReturnValue({ insert });
    return insert;
  };

  it("writes one event with ids and the fixed code only", async () => {
    const insert = audit({ error: null });
    await expect(recordExtractionFailure(new DocumentExtractionError("secret parser detail", "no_text", true), context)).resolves.toBe("no_text");
    expect(supabaseAdmin.from).toHaveBeenCalledWith("audit_logs");
    expect(insert.mock.calls).toEqual([[{
      company_id: "company-1", user_id: "admin-1", action: "Document Extraction Failed", entity_type: "policy_document", entity_id: "doc-1",
      metadata: { policyId: "policy-1", failureCode: "no_text", trigger: "upload" },
    }]]);
  });

  it("writes nothing when the document was not marked failed, or for another kind of error", async () => {
    const insert = audit({ error: null });
    await expect(recordExtractionFailure(new DocumentExtractionError("x", "unreadable", false), context)).resolves.toBe("unreadable");
    await expect(recordExtractionFailure(new Error("x"), context)).resolves.toBeUndefined();
    expect(insert).not.toHaveBeenCalled();
  });

  it("never throws when the audit write fails, and reports it without detail", async () => {
    audit({ error: { message: "synthetic" } });
    await expect(recordExtractionFailure(new DocumentExtractionError("secret parser detail", "no_text", true), context)).resolves.toBe("no_text");
    expect(reportServerError).toHaveBeenCalledTimes(1);
    const [reported] = (reportServerError as jest.Mock).mock.calls[0] as [Error];
    expect(reported.message).not.toMatch(/secret|synthetic/);
  });
});
