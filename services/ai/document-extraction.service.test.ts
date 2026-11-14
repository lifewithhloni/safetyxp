import { describe, expect, it, jest, beforeEach, afterEach } from "@jest/globals";

// Mock supabaseAdmin before importing the service under test.
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: jest.fn(),
    storage: {
      from: jest.fn(),
    },
  },
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: jest.fn(),
}));

// G2c-5: the structure table writes are tested in document-structure-persistence.service.test.ts.
// Here they are stubbed (these mocks model policy_documents updates only); the real metadata
// validation still runs on every extraction.
jest.mock("@/services/ai/document-structure-persistence.service", () => ({
  ...jest.requireActual<typeof import("@/services/ai/document-structure-persistence.service")>("@/services/ai/document-structure-persistence.service"),
  removeStaleDocumentStructure: jest.fn(async () => undefined),
  persistDocumentStructure: jest.fn(async () => ({ status: "persisted", structureStatus: "ready", failureCode: null })),
}));

// R2: stored-file validation of the Storage read (document row lookup, canonical path, capped
// stream, recorded size and type, signature) is tested in stored-policy-document.service.test.ts.
// These tests model the Storage read as before: one download through the storage mock.
jest.mock("@/services/ai/stored-policy-document.service", () => ({
  ...jest.requireActual<typeof import("@/services/ai/stored-policy-document.service")>("@/services/ai/stored-policy-document.service"),
  readValidatedStoredPolicyDocument: jest.fn(async (input: { storagePath: string }) => {
    const { supabaseAdmin: admin } = jest.requireMock<{ supabaseAdmin: { storage: { from: (bucket: string) => { download: (path: string) => Promise<{ data: Blob | null; error: unknown }> } } } }>("@/lib/supabase/admin");
    const { data, error } = await admin.storage.from("policy-documents").download(input.storagePath);
    if (error || !data) throw new Error("Failed to download document from storage.");
    return Buffer.from(await data.arrayBuffer());
  }),
}));

// Records module evaluation and parser lifecycle steps, in order, for the ordering tests below.
const mockLifecycle: string[] = [];
// How the mocked PDF.js worker module behaves the next time it is evaluated.
let mockWorkerBehaviour: "register" | "throw" | "no-global" = "register";

// The real worker module (like pdf-parse) needs --experimental-vm-modules in Jest. The mock does what
// the real one does on import: it sets globalThis.pdfjsWorker.
jest.mock("pdfjs-dist/legacy/build/pdf.worker.mjs", () => {
  mockLifecycle.push("worker-module-evaluated");
  if (mockWorkerBehaviour === "throw") throw new Error("Cannot load the PDF.js worker module.");
  if (mockWorkerBehaviour === "register") {
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: {} };
  }
  return { WorkerMessageHandler: {} };
});

// pdf-parse v2 depends on pdfjs-dist which requires --experimental-vm-modules in Jest.
// We mock it here so unit tests focus on the service logic (DB updates, error paths).
// Real PDF parsing is exercised in integration/e2e tests.
jest.mock("pdf-parse", () => {
  mockLifecycle.push("pdf-parse-module-evaluated");
  return {
    PDFParse: jest.fn().mockImplementation(() => {
      mockLifecycle.push("parser-constructed");
      return {
        getInfo: jest.fn<() => Promise<{ total: number }>>().mockImplementation(async () => {
          mockLifecycle.push("getInfo");
          return { total: 1 };
        }),
        getText: jest.fn<() => Promise<{ text: string; pages: Array<{ num: number; text: string }> }>>().mockImplementation(async () => {
          mockLifecycle.push("getText");
          const text = "SafetyXP unit test extracted text sufficient for validation purposes.";
          return { text, pages: [{ num: 1, text }] };
        }),
        destroy: jest.fn<() => Promise<void>>().mockImplementation(async () => {
          mockLifecycle.push("destroy");
        }),
      };
    }),
  };
});

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import {
  createPdfWorkerRegistration,
  extractAndPersistDocumentText,
  extractTextFromDocument,
  validateDocumentExtraction,
  MIN_EXTRACTED_TEXT_LENGTH,
  SUPPORTED_MIME_TYPES,
} from "./document-analysis.service";
import { buildSyntheticPdf } from "@/test/fixtures/synthetic-pdf";
import { createHash } from "node:crypto";

/**
 * The exact version 2 "ready" update (G2c-5): the text with its extraction metadata in one UPDATE.
 * The hash is computed here independently of the service; parser versions are the installed ones.
 */
function readyUpdate(text: string, format: "pdf" | "docx" = "pdf", pageCount: number | null = format === "pdf" ? 1 : null) {
  return {
    extracted_text: text,
    processing_status: "ready",
    extraction_version: 2,
    text_sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    parser_versions: format === "pdf" ? { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" } : { mammoth: "1.12.1" },
    page_count: pageCount,
  };
}

/** A real, verifiable one-page synthetic PDF: extraction now walks the page tree before pdf.js runs. */
const ONE_PAGE_PDF = buildSyntheticPdf(1);
const DOWNLOADED_PDF = buildSyntheticPdf(1, { pageText: "downloaded" });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type UpdateResult = { data: Array<{ id: string }> | null; error: { message: string } | null };
type RecordedUpdate = { table: string; values: Record<string, unknown>; eq: unknown[]; select: unknown[] };

const ONE_ROW: UpdateResult = { data: [{ id: "doc" }], error: null };
const NO_ROWS: UpdateResult = { data: [], error: null };
const TWO_ROWS: UpdateResult = { data: [{ id: "doc" }, { id: "other" }], error: null };
const dbError = (message: string): UpdateResult => ({ data: null, error: { message } });

/**
 * Models supabase-js: from(table).update(values).eq(column, value).select("id") resolves to
 * { data, error } and never throws on database errors. Each update resolves with the next
 * scripted result (one updated row by default) and is recorded in order.
 */
function mockPolicyDocumentUpdates(results: UpdateResult[] = []): RecordedUpdate[] {
  const calls: RecordedUpdate[] = [];
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => ({
    update: (values: Record<string, unknown>) => ({
      eq: (...eqArgs: unknown[]) => ({
        select: (...selectArgs: unknown[]) => {
          calls.push({ table: String(table), values, eq: eqArgs, select: selectArgs });
          return Promise.resolve(results[calls.length - 1] ?? ONE_ROW);
        },
      }),
    }),
  }));
  return calls;
}

function mockPdfText(text: string) {
  return import("pdf-parse").then(({ PDFParse }) => {
    (PDFParse as unknown as jest.Mock).mockImplementationOnce(() => ({
      getInfo: jest.fn<() => Promise<{ total: number }>>().mockResolvedValue({ total: 1 }),
      getText: jest.fn<() => Promise<{ text: string; pages: Array<{ num: number; text: string }> }>>().mockResolvedValue({ text, pages: [{ num: 1, text }] }),
      destroy: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    }));
  });
}

const PDF_INPUT = {
  policyDocumentId: "doc-pdf-001",
  storagePath: "company-a/policy-a/policy.pdf",
  fileType: "application/pdf",
};

function makeStorageMock(
  downloadResult: { data: unknown; error: unknown },
  removeResult = { error: null }
) {
  return {
    download: jest.fn<() => Promise<{ data: unknown; error: unknown }>>().mockResolvedValue(downloadResult),
    remove: jest.fn<() => Promise<{ error: unknown }>>().mockResolvedValue(removeResult),
  };
}



// Minimal valid DOCX as a Buffer (created via JSZip-compatible structure).
// Mammoth requires a proper Open XML zip. We create the smallest valid one.
async function minimalDocxBuffer(): Promise<Buffer> {
  const JSZip = (await import("jszip" as string)).default ?? (await import("jszip" as string));
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml"
    ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.folder("_rels")!.file(
    ".rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
    Target="word/document.xml"/>
</Relationships>`
  );
  zip.folder("word")!.file(
    "document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>SafetyXP extraction test document with sufficient content for validation.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const arrayBuffer = await zip.generateAsync({ type: "arraybuffer" });
  return Buffer.from(arrayBuffer);
}

// ---------------------------------------------------------------------------
// Tests: SUPPORTED_MIME_TYPES
// ---------------------------------------------------------------------------

describe("SUPPORTED_MIME_TYPES", () => {
  it("includes PDF", () => {
    expect(SUPPORTED_MIME_TYPES.has("application/pdf")).toBe(true);
  });

  it("includes DOCX", () => {
    expect(
      SUPPORTED_MIME_TYPES.has(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      )
    ).toBe(true);
  });

  it("excludes unsupported types", () => {
    expect(SUPPORTED_MIME_TYPES.has("application/vnd.openxmlformats-officedocument.presentationml.presentation")).toBe(false);
    expect(SUPPORTED_MIME_TYPES.has("text/plain")).toBe(false);
    expect(SUPPORTED_MIME_TYPES.has("image/png")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tests: validateDocumentExtraction
// ---------------------------------------------------------------------------

describe("validateDocumentExtraction", () => {
  it("returns true for sufficiently long text", () => {
    expect(validateDocumentExtraction("This is a valid document with enough content.")).toBe(true);
  });

  it("returns false for empty string", () => {
    expect(validateDocumentExtraction("")).toBe(false);
  });

  it("returns false for whitespace-only string", () => {
    expect(validateDocumentExtraction("   ")).toBe(false);
  });

  it("returns false for text shorter than 20 chars", () => {
    expect(validateDocumentExtraction("too short")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tests: extractTextFromDocument (legacy in-memory path)
// ---------------------------------------------------------------------------

describe("extractTextFromDocument (inline content)", () => {
  it("resolves with inline content when file has content field", async () => {
    const text = await extractTextFromDocument({
      name: "policy.pdf",
      type: "application/pdf",
      content: "This is the inline document content used in tests.",
    });
    expect(text).toBe("This is the inline document content used in tests.");
  });

  it("rejects for unsupported MIME type when no inline content is provided", async () => {
    // Pass an object that looks like a File (has name+type but no content field)
    // so the MIME-type guard runs instead of the inline-content early-return.
    const filelike = { name: "file.pptx", type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" } as Parameters<typeof extractTextFromDocument>[0];
    await expect(extractTextFromDocument(filelike)).rejects.toThrow("Unsupported document type.");
  });
});

// ---------------------------------------------------------------------------
// Tests: extractAndPersistDocumentText
// ---------------------------------------------------------------------------

describe("extractAndPersistDocumentText — successful persistence", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("saves 'extracting', then the text with 'ready', on the one document row, and returns the persisted text", async () => {
    const calls = mockPolicyDocumentUpdates();
    const storage = makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null });
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(storage);

    const result = await extractAndPersistDocumentText(PDF_INPUT);

    expect(calls).toHaveLength(2);
    expect(calls[0].values).toEqual({ processing_status: "extracting" });
    expect(calls[1].values).toEqual(readyUpdate(result.text));
    for (const call of calls) {
      expect(call.table).toBe("policy_documents");
      expect(call.eq).toEqual(["id", "doc-pdf-001"]);
      expect(call.select).toEqual(["id"]);
      expect(call.values).not.toHaveProperty("updated_at");
    }
    expect(result.text).toBe("SafetyXP unit test extracted text sufficient for validation purposes.");
    expect(storage.download).toHaveBeenCalledWith("company-a/policy-a/policy.pdf");
    expect(reportServerError).not.toHaveBeenCalled();
  });

  it("extracts text from a valid DOCX and saves it with 'ready'", async () => {
    const calls = mockPolicyDocumentUpdates();
    const docxBuffer = await minimalDocxBuffer();
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([new Uint8Array(docxBuffer)]), error: null })
    );

    const result = await extractAndPersistDocumentText({
      policyDocumentId: "doc-docx-001",
      storagePath: "company-a/policy-a/policy.docx",
      fileType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });

    expect(result.text).toContain("SafetyXP extraction test document");
    expect(calls.map((call) => call.values)).toEqual([
      { processing_status: "extracting" },
      readyUpdate(result.text, "docx"),
    ]);
  });
});

describe("extractAndPersistDocumentText — database update failures", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("stops before downloading when the 'extracting' update returns an error", async () => {
    const calls = mockPolicyDocumentUpdates([dbError("connection reset")]);

    await expect(extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow(
      'Failed to save policy document status "extracting": connection reset'
    );

    expect(calls).toHaveLength(1);
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(reportServerError).toHaveBeenCalledTimes(1);
    expect(reportServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ failure_scope: "persistence" }));
  });

  it("stops before downloading when the 'extracting' update changes no row", async () => {
    const calls = mockPolicyDocumentUpdates([NO_ROWS]);

    await expect(extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow('status "extracting" updated 0 rows instead of 1');
    expect(calls).toHaveLength(1);
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
  });

  it("throws and marks the document failed when the 'ready' update returns an error", async () => {
    const calls = mockPolicyDocumentUpdates([ONE_ROW, dbError('column "updated_at" does not exist')]);
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    await expect(extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow('Failed to save policy document status "ready"');

    expect(calls.map((call) => call.values.processing_status)).toEqual(["extracting", "ready", "failed"]);
    expect(calls[2].values).toEqual({ processing_status: "failed" });
  });

  it("throws and marks the document failed when the 'ready' update changes no row", async () => {
    const calls = mockPolicyDocumentUpdates([ONE_ROW, NO_ROWS]);
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    await expect(extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow('status "ready" updated 0 rows instead of 1');
    expect(calls.at(-1)?.values).toEqual({ processing_status: "failed" });
  });

  it("throws when an update unexpectedly changes more than one row", async () => {
    const calls = mockPolicyDocumentUpdates([ONE_ROW, TWO_ROWS]);
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    await expect(extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow('status "ready" updated 2 rows instead of 1');
    expect(calls.at(-1)?.values).toEqual({ processing_status: "failed" });
  });

  it("reports a failed 'failed' update to Sentry and still throws the original extraction error", async () => {
    await mockPdfText("x"); // too short
    const calls = mockPolicyDocumentUpdates([ONE_ROW, dbError("database unavailable")]);
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    await expect(extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow("Extracted text is empty or too short to be useful.");

    expect(calls.map((call) => call.values.processing_status)).toEqual(["extracting", "failed"]);
    const reports = (reportServerError as jest.Mock).mock.calls;
    expect(reports).toHaveLength(2);
    const [statusReport] = reports.filter(([, context]) => (context as { operation?: string }).operation === "mark_extraction_failed");
    expect((statusReport[0] as Error).message).toContain('Failed to save policy document status "failed": database unavailable');
    expect(statusReport[1]).toMatchObject({ component: "document_processing", failure_scope: "persistence", file_type: "pdf" });
    const [extractionReport] = reports.filter(([, context]) => (context as { operation?: string }).operation === "extract_document_text");
    expect((extractionReport[0] as Error).message).toBe("Extracted text is empty or too short to be useful.");
  });

  it("keeps the original 'ready' persistence error when marking the document failed also fails", async () => {
    mockPolicyDocumentUpdates([ONE_ROW, dbError("first failure"), dbError("second failure")]);
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    const rejection = extractAndPersistDocumentText(PDF_INPUT);
    await expect(rejection).rejects.toThrow('Failed to save policy document status "ready": first failure');
    await expect(rejection).rejects.not.toThrow("second failure");
  });
});

describe("extractAndPersistDocumentText — minimum text length", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("uses the AI generation threshold of 50 characters", () => {
    expect(MIN_EXTRACTED_TEXT_LENGTH).toBe(50);
  });

  it("rejects 49 usable characters without saving 'ready'", async () => {
    await mockPdfText(`   ${"a".repeat(49)}   `);
    const calls = mockPolicyDocumentUpdates();
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    await expect(extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow("Extracted text is empty or too short to be useful.");
    expect(calls.map((call) => call.values)).toEqual([{ processing_status: "extracting" }, { processing_status: "failed" }]);
  });

  it("accepts exactly 50 usable characters and saves them with 'ready'", async () => {
    const fifty = "a".repeat(50);
    await mockPdfText(`   ${fifty}   `);
    const calls = mockPolicyDocumentUpdates();
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    const result = await extractAndPersistDocumentText(PDF_INPUT);

    expect(result.text).toBe(fifty);
    expect(calls[1].values).toEqual(readyUpdate(fifty));
  });
});

describe("extractAndPersistDocumentText — extraction failures", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("marks processing_status=failed when pdf-parse throws (corrupt/empty PDF)", async () => {
    const { PDFParse } = await import("pdf-parse");
    (PDFParse as unknown as jest.Mock).mockImplementationOnce(() => ({
      getInfo: jest.fn<() => Promise<{ total: number }>>().mockResolvedValue({ total: 1 }),
      getText: jest.fn<() => Promise<never>>().mockRejectedValue(new Error("Invalid PDF structure.")),
      destroy: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    }));
    const calls = mockPolicyDocumentUpdates();
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      // A verifiable page tree, so the failure comes from pdf-parse itself.
      makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null })
    );

    await expect(
      extractAndPersistDocumentText({
        policyDocumentId: "doc-bad-001",
        storagePath: "company-a/policy-a/corrupt.pdf",
        fileType: "application/pdf",
      })
    ).rejects.toThrow("Invalid PDF structure.");

    expect(calls.map((call) => call.values)).toEqual([{ processing_status: "extracting" }, { processing_status: "failed" }]);
    expect(reportServerError).toHaveBeenCalledTimes(1);
  });

  it("marks processing_status=failed when DOCX is invalid", async () => {
    const calls = mockPolicyDocumentUpdates();
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([Buffer.from("not a docx")]), error: null })
    );

    await expect(
      extractAndPersistDocumentText({
        policyDocumentId: "doc-bad-docx-001",
        storagePath: "company-a/policy-a/bad.docx",
        fileType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      })
    ).rejects.toThrow();

    expect(calls.at(-1)?.values).toEqual({ processing_status: "failed" });
  });

  it("rejects and marks failed for unsupported MIME type", async () => {
    const calls = mockPolicyDocumentUpdates();
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: new Blob([Buffer.from("pptx content")]), error: null })
    );

    await expect(
      extractAndPersistDocumentText({
        policyDocumentId: "doc-pptx-001",
        storagePath: "company-a/policy-a/deck.pptx",
        fileType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      })
    ).rejects.toThrow("Unsupported file type");

    expect(calls.at(-1)?.values).toEqual({ processing_status: "failed" });
  });

  it("rejects and marks failed when storage download fails", async () => {
    const calls = mockPolicyDocumentUpdates();
    (supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
      makeStorageMock({ data: null, error: new Error("Object not found") })
    );

    await expect(
      extractAndPersistDocumentText({
        policyDocumentId: "doc-dl-fail-001",
        storagePath: "company-a/policy-a/missing.pdf",
        fileType: "application/pdf",
      })
    ).rejects.toThrow("Failed to download document from storage.");

    expect(calls.at(-1)?.values).toEqual({ processing_status: "failed" });
  });
});

// ---------------------------------------------------------------------------
// Tests: PDF.js worker registration (E2.3.2.2)
// ---------------------------------------------------------------------------

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createPdfWorkerRegistration", () => {
  it("loads the worker once for sequential callers", async () => {
    const load = jest.fn<() => Promise<unknown>>().mockResolvedValue(undefined);
    const ensure = createPdfWorkerRegistration(load);

    await ensure();
    await ensure();
    await ensure();

    expect(load).toHaveBeenCalledTimes(1);
  });

  it("shares one pending registration between concurrent callers", async () => {
    const pending = deferred();
    const load = jest.fn(() => pending.promise);
    const ensure = createPdfWorkerRegistration(load);

    const callers = [ensure(), ensure(), ensure(), ensure(), ensure()];
    expect(load).toHaveBeenCalledTimes(1);
    expect(new Set(callers).size).toBe(1);

    pending.resolve();
    await Promise.all(callers);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed registration: every waiting caller sees the error and the next call retries", async () => {
    const failing = deferred();
    const load = jest
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => failing.promise)
      .mockResolvedValueOnce(undefined);
    const ensure = createPdfWorkerRegistration(load);

    const first = ensure();
    const second = ensure();
    failing.reject(new Error("Cannot load the PDF.js worker module."));

    await expect(first).rejects.toThrow("Cannot load the PDF.js worker module.");
    await expect(second).rejects.toThrow("Cannot load the PDF.js worker module.");
    expect(load).toHaveBeenCalledTimes(1);

    await expect(ensure()).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Tests: worker ordering and parser lifecycle inside extractAndPersistDocumentText.
// Each test resets the module registry, so the service's one-time registration starts unset.
// ---------------------------------------------------------------------------

type ServiceModule = typeof import("./document-analysis.service");
type AdminModule = typeof import("@/lib/supabase/admin");
type SentryModule = typeof import("@/lib/security/sentry-server");
type PdfParseModule = { PDFParse: jest.Mock };

async function withFreshService<T>(
  run: (modules: { service: ServiceModule; admin: AdminModule; sentry: SentryModule; pdfParse: () => Promise<PdfParseModule> }) => Promise<T>,
): Promise<T> {
  // jest.resetModules() empties both the module and the mock registry, so the service (and its
  // one-time worker registration) and every mocked module are created afresh for this test.
  jest.resetModules();
  const service = await import("./document-analysis.service");
  const admin = await import("@/lib/supabase/admin");
  const sentry = await import("@/lib/security/sentry-server");
  return run({ service, admin, sentry, pdfParse: () => import("pdf-parse") as unknown as Promise<PdfParseModule> });
}

function scriptUpdates(admin: AdminModule) {
  const values: Record<string, unknown>[] = [];
  (admin.supabaseAdmin.from as unknown as jest.Mock).mockImplementation(() => ({
    update: (v: Record<string, unknown>) => ({
      eq: () => ({
        select: () => {
          values.push(v);
          return Promise.resolve(ONE_ROW);
        },
      }),
    }),
  }));
  (admin.supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
    makeStorageMock({ data: new Blob([ONE_PAGE_PDF]), error: null }),
  );
  return values;
}

describe("extractAndPersistDocumentText — PDF.js worker and parser lifecycle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLifecycle.length = 0;
    mockWorkerBehaviour = "register";
    delete (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker;
  });

  it("registers the worker before pdf-parse is loaded and before any parser is constructed, then destroys the parser", async () => {
    await withFreshService(async ({ service, admin }) => {
      const updates = scriptUpdates(admin);

      const result = await service.extractAndPersistDocumentText(PDF_INPUT);

      expect(result.text).toBe("SafetyXP unit test extracted text sufficient for validation purposes.");
      expect(updates.at(-1)).toEqual(readyUpdate(result.text));
      expect(mockLifecycle).toEqual([
        "worker-module-evaluated",
        "pdf-parse-module-evaluated",
        "parser-constructed",
        "getInfo",
        "getText",
        "destroy",
      ]);
    });
  });

  it("does not register the worker again for later extractions in the same process", async () => {
    await withFreshService(async ({ service, admin }) => {
      scriptUpdates(admin);

      await service.extractAndPersistDocumentText(PDF_INPUT);
      await service.extractAndPersistDocumentText({ ...PDF_INPUT, policyDocumentId: "doc-pdf-002" });

      expect(mockLifecycle.filter((step) => step === "worker-module-evaluated")).toHaveLength(1);
      expect(mockLifecycle.filter((step) => step === "parser-constructed")).toHaveLength(2);
      expect(mockLifecycle.filter((step) => step === "destroy")).toHaveLength(2);
    });
  });

  it("destroys the parser when text extraction fails and keeps the original error", async () => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const updates = scriptUpdates(admin);
      const destroy = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      (await pdfParse()).PDFParse.mockImplementationOnce(() => ({
        getInfo: jest.fn<() => Promise<{ total: number }>>().mockResolvedValue({ total: 1 }),
        getText: jest.fn<() => Promise<never>>().mockRejectedValue(new Error("Invalid PDF structure.")),
        destroy,
      }));

      await expect(service.extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow("Invalid PDF structure.");

      expect(destroy).toHaveBeenCalledTimes(1);
      expect(updates.at(-1)).toEqual({ processing_status: "failed" });
    });
  });

  it("keeps the original extraction error when parser cleanup also fails, and reports the cleanup failure", async () => {
    await withFreshService(async ({ service, admin, sentry, pdfParse }) => {
      const updates = scriptUpdates(admin);
      (await pdfParse()).PDFParse.mockImplementationOnce(() => ({
        getInfo: jest.fn<() => Promise<{ total: number }>>().mockResolvedValue({ total: 1 }),
        getText: jest.fn<() => Promise<never>>().mockRejectedValue(new Error("Invalid PDF structure.")),
        destroy: jest.fn<() => Promise<void>>().mockRejectedValue(new Error("destroy failed")),
      }));

      await expect(service.extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow("Invalid PDF structure.");

      expect(updates.at(-1)).toEqual({ processing_status: "failed" });
      const operations = (sentry.reportServerError as jest.Mock).mock.calls.map((call) => (call[1] as { operation: string }).operation);
      expect(operations).toEqual(["destroy_pdf_parser", "extract_document_text"]);
    });
  });

  it("still saves the extracted text when only parser cleanup fails", async () => {
    await withFreshService(async ({ service, admin, sentry, pdfParse }) => {
      const updates = scriptUpdates(admin);
      (await pdfParse()).PDFParse.mockImplementationOnce(() => ({
        getInfo: jest.fn<() => Promise<{ total: number }>>().mockResolvedValue({ total: 1 }),
        getText: jest.fn<() => Promise<{ text: string; pages: Array<{ num: number; text: string }> }>>().mockResolvedValue({
          text: "x".repeat(MIN_EXTRACTED_TEXT_LENGTH),
          pages: [{ num: 1, text: "x".repeat(MIN_EXTRACTED_TEXT_LENGTH) }],
        }),
        destroy: jest.fn<() => Promise<void>>().mockRejectedValue(new Error("destroy failed")),
      }));

      const result = await service.extractAndPersistDocumentText(PDF_INPUT);

      expect(result.text).toBe("x".repeat(MIN_EXTRACTED_TEXT_LENGTH));
      expect(updates.at(-1)).toEqual(readyUpdate(result.text));
      const operations = (sentry.reportServerError as jest.Mock).mock.calls.map((call) => (call[1] as { operation: string }).operation);
      expect(operations).toEqual(["destroy_pdf_parser"]);
    });
  });

  it("does not try to destroy a parser that could not be constructed", async () => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      scriptUpdates(admin);
      (await pdfParse()).PDFParse.mockImplementationOnce(() => {
        throw new Error("Invalid parameters passed to PDFParse.");
      });

      await expect(service.extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow("Invalid parameters passed to PDFParse.");
      expect(mockLifecycle).not.toContain("destroy");
    });
  });

  it("fails the document without constructing a parser when the worker cannot be loaded, then retries on the next extraction", async () => {
    await withFreshService(async ({ service, admin }) => {
      const updates = scriptUpdates(admin);
      mockWorkerBehaviour = "throw";

      await expect(service.extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow("Cannot load the PDF.js worker module.");
      expect(updates.at(-1)).toEqual({ processing_status: "failed" });
      expect(mockLifecycle).not.toContain("parser-constructed");

      mockWorkerBehaviour = "register";
      const result = await service.extractAndPersistDocumentText({ ...PDF_INPUT, policyDocumentId: "doc-pdf-retry" });

      expect(result.text).toBe("SafetyXP unit test extracted text sufficient for validation purposes.");
      expect(mockLifecycle.filter((step) => step === "worker-module-evaluated")).toHaveLength(2);
    });
  });

  it("rejects a worker module that loads but does not register its message handler", async () => {
    await withFreshService(async ({ service, admin }) => {
      const updates = scriptUpdates(admin);
      mockWorkerBehaviour = "no-global";

      await expect(service.extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow(
        "The PDF.js worker module loaded but did not register its message handler.",
      );
      expect(updates.at(-1)).toEqual({ processing_status: "failed" });
      expect(mockLifecycle).not.toContain("parser-constructed");
    });
  });

  it("does not load the PDF.js worker for DOCX documents", async () => {
    await withFreshService(async ({ service, admin }) => {
      scriptUpdates(admin);
      (admin.supabaseAdmin.storage.from as jest.Mock).mockReturnValue(
        makeStorageMock({ data: new Blob([new Uint8Array(await minimalDocxBuffer())]), error: null }),
      );

      await service.extractAndPersistDocumentText({
        policyDocumentId: "doc-docx-lifecycle",
        storagePath: "company-a/policy-a/policy.docx",
        fileType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });

      expect(mockLifecycle).not.toContain("worker-module-evaluated");
    });
  });
});

// ---------------------------------------------------------------------------
// Tests: development-only extraction diagnostic
// ---------------------------------------------------------------------------

describe("extractAndPersistDocumentText — development diagnostic", () => {
  const env = process.env as Record<string, string | undefined>;
  const originalNodeEnv = env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    // A fresh registry also gives pdf-parse a fresh mock, so no queued implementation carries over.
    jest.resetModules();
    mockWorkerBehaviour = "register";
  });

  let consoleError: ReturnType<typeof jest.spyOn> | null = null;

  afterEach(() => {
    env.NODE_ENV = originalNodeEnv;
    consoleError?.mockRestore();
    consoleError = null;
  });

  async function failExtraction(errorMessage: string) {
    const service = await import("./document-analysis.service");
    const admin = await import("@/lib/supabase/admin");
    const getText = jest.fn<() => Promise<never>>().mockRejectedValue(new Error(errorMessage));
    ((await import("pdf-parse")) as unknown as PdfParseModule).PDFParse.mockImplementationOnce(() => ({
      getInfo: jest.fn<() => Promise<{ total: number }>>().mockResolvedValue({ total: 1 }),
      getText,
      destroy: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    }));
    const updates = scriptUpdates(admin);
    await expect(service.extractAndPersistDocumentText(PDF_INPUT)).rejects.toThrow(errorMessage);
    // The parser failure path was really reached, so the logging assertions below are not vacuous.
    expect(getText).toHaveBeenCalledTimes(1);
    expect(updates.at(-1)).toEqual({ processing_status: "failed" });
  }

  it("logs the error class and a URL-free message in development only", async () => {
    env.NODE_ENV = "development";
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});

    await failExtraction('Setting up fake worker failed: "see https://example.invalid/worker?token=secret".');

    expect(consoleError).toHaveBeenCalledTimes(1);
    const line = String(consoleError?.mock.calls[0]?.[0]);
    expect(line).toContain("[document-extraction] pdf extraction failed: Error: Setting up fake worker failed");
    expect(line).not.toContain("https://");
    expect(line).not.toContain("token=secret");
  });

  it("logs nothing outside development", async () => {
    env.NODE_ENV = "production";
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});

    await failExtraction("Invalid PDF structure.");

    expect(consoleError).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// E2.3.2.4 S3: page and text limits, and extraction from the caller's validated bytes
// ---------------------------------------------------------------------------

type S3Update = { id: unknown; values: Record<string, unknown> };

/** Records every policy_documents update with the row id it targeted; every update changes one row. */
function recordUpdates(admin: AdminModule) {
  const updates: S3Update[] = [];
  (admin.supabaseAdmin.from as unknown as jest.Mock).mockImplementation(() => ({
    update: (values: Record<string, unknown>) => ({
      eq: (_column: unknown, id: unknown) => ({
        select: () => {
          updates.push({ id, values });
          return Promise.resolve(ONE_ROW);
        },
      }),
    }),
  }));
  const storage = makeStorageMock({ data: new Blob([DOWNLOADED_PDF]), error: null });
  (admin.supabaseAdmin.storage.from as jest.Mock).mockReturnValue(storage);
  return { updates, storage };
}

type FakeParser = {
  options?: { data?: unknown };
  getInfo: jest.Mock;
  getText: jest.Mock;
  destroy: jest.Mock;
};

/** Scripts the next PDF parser: what getInfo reports as the page count, and the text getText returns. */
async function nextPdfParser(
  pdfParse: () => Promise<PdfParseModule>,
  script: { total?: unknown; infoError?: Error; text?: string; textTotal?: number; destroyError?: Error },
) {
  const parser: FakeParser = {
    getInfo: jest.fn(async () => {
      if (script.infoError) throw script.infoError;
      return { total: script.total };
    }),
    getText: jest.fn(async () => {
      const text = script.text ?? VALID_TEXT;
      const count = typeof script.total === "number" && Number.isInteger(script.total) && script.total > 0 ? script.total : 1;
      const pages = Array.from({ length: count }, (_, i) => ({ num: i + 1, text: i === 0 ? text : "" }));
      return script.textTotal === undefined ? { text, pages } : { text, total: script.textTotal, pages };
    }),
    destroy: jest.fn(async () => {
      if (script.destroyError) throw script.destroyError;
    }),
  };
  (await pdfParse()).PDFParse.mockImplementationOnce((options: unknown) => {
    parser.options = options as { data?: unknown };
    return parser;
  });
  return parser;
}

const VALID_TEXT = "SafetyXP synthetic policy text that is comfortably longer than fifty characters.";

async function docxWithText(text: string): Promise<Buffer> {
  const JSZip = (await import("jszip" as string)).default ?? (await import("jszip" as string));
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.folder("_rels")!.file(
    ".rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.folder("word")!.file(
    "document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  );
  return Buffer.from(await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" }));
}

const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PDF_BYTES = new Uint8Array(buildSyntheticPdf(1, { pageText: "validated bytes" }));

function readyUpdates(updates: S3Update[]) {
  return updates.filter((update) => update.values.processing_status === "ready");
}

describe("extractAndPersistDocumentText — PDF page limit (S3)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerBehaviour = "register";
    delete (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker;
  });

  it("uses a 500-page limit", async () => {
    await withFreshService(async ({ service }) => {
      expect(service.MAX_PDF_PAGES).toBe(500);
    });
  });

  it.each([1, 120, 499, 500])("extracts a %i-page PDF", async (total) => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { total });
      const bytes = new Uint8Array(buildSyntheticPdf(total));

      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: bytes })).resolves.toMatchObject({ text: VALID_TEXT });

      expect(parser.getInfo).toHaveBeenCalledTimes(1);
      expect(parser.getText).toHaveBeenCalledTimes(1);
      expect(parser.destroy).toHaveBeenCalledTimes(1);
      expect(updates.at(-1)?.values).toEqual(readyUpdate(VALID_TEXT, "pdf", total));
    });
  });

  it.each([501, 1_200])("refuses a PDF whose page tree really holds %i pages before pdf.js is loaded, and marks it failed", async (pages) => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { total: pages });
      const bytes = new Uint8Array(buildSyntheticPdf(pages));

      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: bytes })).rejects.toThrow("The PDF has more than 500 pages.");

      expect((await pdfParse()).PDFParse).not.toHaveBeenCalled();
      expect(parser.getInfo).not.toHaveBeenCalled();
      expect(readyUpdates(updates)).toEqual([]);
      expect(updates.at(-1)?.values).toEqual({ processing_status: "failed" });
    });
  });

  it.each([501, 10_000])("refuses a PDF that pdf.js reports as %i pages before extracting any text, and destroys the parser", async (total) => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { total });

      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: PDF_BYTES })).rejects.toThrow("The PDF has more than 500 pages.");

      expect(parser.getText).not.toHaveBeenCalled();
      expect(parser.destroy).toHaveBeenCalledTimes(1);
      expect(readyUpdates(updates)).toEqual([]);
      expect(updates.at(-1)?.values).toEqual({ processing_status: "failed" });
    });
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
    ["a string", "500"],
  ])("fails closed when the page count is %s", async (_label, total) => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { total });

      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: PDF_BYTES })).rejects.toThrow("The PDF page count could not be determined.");

      expect(parser.getText).not.toHaveBeenCalled();
      expect(parser.destroy).toHaveBeenCalledTimes(1);
      expect(readyUpdates(updates)).toEqual([]);
    });
  });

  it("fails when pdf.js cannot read the page tree (malformed page metadata)", async () => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { infoError: new Error("Page count is not an integer.") });

      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: PDF_BYTES })).rejects.toThrow("Page count is not an integer.");

      expect(parser.getText).not.toHaveBeenCalled();
      expect(parser.destroy).toHaveBeenCalledTimes(1);
      expect(updates.at(-1)?.values).toEqual({ processing_status: "failed" });
    });
  });

  it("fails when the text pass reports more pages than the limit, even if the first check passed", async () => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      await nextPdfParser(pdfParse, { total: 1, textTotal: 501 });

      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: PDF_BYTES })).rejects.toThrow("The PDF has more than 500 pages.");
      expect(readyUpdates(updates)).toEqual([]);
    });
  });

  it("keeps the page-limit error when parser cleanup also fails, and reports the cleanup failure", async () => {
    await withFreshService(async ({ service, admin, sentry, pdfParse }) => {
      recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { total: 501, destroyError: new Error("destroy failed") });

      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: PDF_BYTES })).rejects.toThrow("The PDF has more than 500 pages.");

      expect(parser.destroy).toHaveBeenCalledTimes(1);
      expect(sentry.reportServerError).toHaveBeenCalledWith(expect.objectContaining({ message: "destroy failed" }), expect.objectContaining({ operation: "destroy_pdf_parser" }));
    });
  });
});

describe("extractAndPersistDocumentText — extracted text limit (S3)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerBehaviour = "register";
    delete (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker;
  });

  async function extractPdfText(text: string) {
    return withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      await nextPdfParser(pdfParse, { total: 1, text });
      const outcome = await service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: PDF_BYTES }).then(
        (result) => ({ ok: true as const, text: result.text }),
        (error: Error) => ({ ok: false as const, message: error.message }),
      );
      return { outcome, updates };
    });
  }

  it("uses a 1,000,000-character limit and keeps the 50-character minimum", async () => {
    await withFreshService(async ({ service }) => {
      expect(service.MAX_EXTRACTED_TEXT_LENGTH).toBe(1_000_000);
      expect(service.MIN_EXTRACTED_TEXT_LENGTH).toBe(50);
    });
  });

  it("refuses 49 characters and accepts 50", async () => {
    const short = await extractPdfText("a".repeat(49));
    expect(short.outcome).toEqual({ ok: false, message: "Extracted text is empty or too short to be useful." });
    expect(readyUpdates(short.updates)).toEqual([]);

    const minimum = await extractPdfText("a".repeat(50));
    expect(minimum.outcome).toEqual({ ok: true, text: "a".repeat(50) });
  });

  it("accepts exactly 1,000,000 characters and saves them unchanged", async () => {
    const { outcome, updates } = await extractPdfText("b".repeat(1_000_000));

    expect(outcome.ok).toBe(true);
    const saved = readyUpdates(updates);
    expect(saved).toHaveLength(1);
    expect((saved[0].values.extracted_text as string).length).toBe(1_000_000);
  });

  it("refuses 1,000,001 characters from a PDF without saving or truncating any text", async () => {
    const { outcome, updates } = await extractPdfText("c".repeat(1_000_001));

    expect(outcome).toEqual({ ok: false, message: "The extracted text is longer than 1000000 characters." });
    expect(readyUpdates(updates)).toEqual([]);
    expect(updates.some((update) => "extracted_text" in update.values)).toBe(false);
    expect(updates.at(-1)?.values).toEqual({ processing_status: "failed" });
  });

  it("measures the normalized text that would be saved, so whitespace cannot hide extra characters", async () => {
    // 1,000,001 characters survive normalization even though the raw text is mostly whitespace around them.
    const padded = `   \r\n\r\n\t ${"d".repeat(1_000_001)} \t\r\n\r\n\r\n   `;
    const over = await extractPdfText(padded);
    expect(over.outcome).toEqual({ ok: false, message: "The extracted text is longer than 1000000 characters." });
    expect(readyUpdates(over.updates)).toEqual([]);

    // Raw text far over the limit that normalizes to under it is what gets saved, and it fits.
    const collapsible = "e   ".repeat(400_000);
    const under = await extractPdfText(collapsible);
    expect(under.outcome.ok).toBe(true);
    const saved = readyUpdates(under.updates)[0].values.extracted_text as string;
    expect(collapsible.length).toBeGreaterThan(1_000_000);
    expect(saved.length).toBeLessThanOrEqual(1_000_000);
    expect(saved).toBe("e ".repeat(400_000).trim());
  });

  it("counts characters outside the Basic Multilingual Plane conservatively (UTF-16 code units)", async () => {
    // 500,001 emoji are 500,001 characters but 1,000,002 code units: refused, never stored over the limit.
    const { outcome } = await extractPdfText("😀".repeat(500_001));
    expect(outcome).toEqual({ ok: false, message: "The extracted text is longer than 1000000 characters." });
  });

  it("refuses DOCX text over the limit, using the real DOCX parser", async () => {
    await withFreshService(async ({ service, admin }) => {
      const { updates } = recordUpdates(admin);
      const bytes = new Uint8Array(await docxWithText("f".repeat(1_000_001)));

      await expect(
        service.extractAndPersistDocumentText({ policyDocumentId: "doc-docx-big", storagePath: "company-a/policy-a/big.docx", fileType: DOCX_TYPE, fileBytes: bytes }),
      ).rejects.toThrow("The extracted text is longer than 1000000 characters.");

      expect(readyUpdates(updates)).toEqual([]);
      expect(updates.at(-1)?.values).toEqual({ processing_status: "failed" });
    });
  });

  it("accepts DOCX text of exactly 1,000,000 characters", async () => {
    await withFreshService(async ({ service, admin }) => {
      const { updates } = recordUpdates(admin);
      const bytes = new Uint8Array(await docxWithText("g".repeat(1_000_000)));

      const result = await service.extractAndPersistDocumentText({ policyDocumentId: "doc-docx-max", storagePath: "company-a/policy-a/max.docx", fileType: DOCX_TYPE, fileBytes: bytes });

      expect(result.text.length).toBe(1_000_000);
      expect(readyUpdates(updates)).toHaveLength(1);
    });
  });
});

describe("extractAndPersistDocumentText — extraction from the caller's validated bytes (S3)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerBehaviour = "register";
    delete (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker;
  });

  it("parses the given PDF bytes without downloading the object again, and leaves the caller's bytes intact", async () => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { storage } = recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { total: 1 });
      const bytes = new Uint8Array(PDF_BYTES);

      await service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: bytes });

      expect(storage.download).not.toHaveBeenCalled();
      expect(admin.supabaseAdmin.storage.from).not.toHaveBeenCalled();
      expect(Buffer.isBuffer(parser.options?.data)).toBe(true);
      expect(Buffer.from(parser.options?.data as Buffer).equals(Buffer.from(PDF_BYTES))).toBe(true);
      expect(bytes.byteLength).toBe(PDF_BYTES.byteLength);
      expect(Buffer.from(bytes).equals(Buffer.from(PDF_BYTES))).toBe(true);
    });
  });

  it("parses the given DOCX bytes without downloading the object again", async () => {
    await withFreshService(async ({ service, admin }) => {
      const { storage, updates } = recordUpdates(admin);
      const bytes = new Uint8Array(await docxWithText("DOCX synthetic policy text for the buffer reuse check, over fifty chars."));

      const result = await service.extractAndPersistDocumentText({ policyDocumentId: "doc-docx", storagePath: "company-a/policy-a/p.docx", fileType: DOCX_TYPE, fileBytes: bytes });

      expect(result.text).toBe("DOCX synthetic policy text for the buffer reuse check, over fifty chars.");
      expect(storage.download).not.toHaveBeenCalled();
      expect(readyUpdates(updates)).toEqual([{ id: "doc-docx", values: readyUpdate(result.text, "docx") }]);
    });
  });

  it("still downloads from Storage when no bytes are given", async () => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { storage } = recordUpdates(admin);
      const parser = await nextPdfParser(pdfParse, { total: 1 });

      await service.extractAndPersistDocumentText(PDF_INPUT);

      expect(storage.download).toHaveBeenCalledWith(PDF_INPUT.storagePath);
      expect(Buffer.from(parser.options?.data as Buffer).equals(DOWNLOADED_PDF)).toBe(true);
    });
  });

  it("keeps concurrent extractions apart: each document gets its own bytes and its own text", async () => {
    await withFreshService(async ({ service, admin }) => {
      const { updates, storage } = recordUpdates(admin);
      const texts = Array.from({ length: 4 }, (_, i) => `Concurrent synthetic policy number ${i} with enough characters to be ready.`);
      const files = await Promise.all(texts.map((text) => docxWithText(text)));

      const results = await Promise.all(
        files.map((file, i) =>
          service.extractAndPersistDocumentText({ policyDocumentId: `doc-${i}`, storagePath: `company-a/policy-a/${i}.docx`, fileType: DOCX_TYPE, fileBytes: new Uint8Array(file) }),
        ),
      );

      expect(results.map((result) => result.text)).toEqual(texts);
      for (let i = 0; i < texts.length; i += 1) {
        expect(readyUpdates(updates).filter((update) => update.id === `doc-${i}`)).toEqual([
          { id: `doc-${i}`, values: readyUpdate(texts[i], "docx") },
        ]);
      }
      expect(storage.download).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// S3 follow-up: the actual page tree, not the declared /Count, decides completeness
// ---------------------------------------------------------------------------

describe("extractAndPersistDocumentText — verified page tree (S3 follow-up)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerBehaviour = "register";
    delete (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker;
  });

  /**
   * Runs extraction on real synthetic bytes, with pdf.js stubbed to report what real pdf.js reports
   * for them (checked offline against pdfjs-dist 5.4.296): the declared /Count, or linearization /N.
   */
  async function extractWith(bytes: Buffer, pdfJsReports: { total: number; pages?: number }) {
    return withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates } = recordUpdates(admin);
      const { PDFParse } = await pdfParse();
      const parser = {
        getInfo: jest.fn(async () => ({ total: pdfJsReports.total })),
        getText: jest.fn(async () => ({
          text: VALID_TEXT,
          total: pdfJsReports.total,
          pages: Array.from({ length: pdfJsReports.pages ?? pdfJsReports.total }, (_, i) => ({ num: i + 1, text: "page" })),
        })),
        destroy: jest.fn(async () => undefined),
      };
      PDFParse.mockImplementationOnce(() => parser);
      const outcome = await service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: new Uint8Array(bytes) }).then(
        () => "ready",
        (error: Error) => error.message,
      );
      return { outcome, updates, parser, constructed: PDFParse.mock.calls.length > 0 };
    });
  }

  it("accepts a correct 100-page tree that pdf.js also reports as 100", async () => {
    const { outcome, updates } = await extractWith(buildSyntheticPdf(100), { total: 100 });
    expect(outcome).toBe("ready");
    expect(readyUpdates(updates)).toHaveLength(1);
  });

  it("accepts a correct 500-page tree", async () => {
    const { outcome } = await extractWith(buildSyntheticPdf({ kids: [250, 250] }), { total: 500 });
    expect(outcome).toBe("ready");
  });

  it("refuses 501 actual pages declared as 501, before pdf.js is loaded", async () => {
    const { outcome, updates, constructed } = await extractWith(buildSyntheticPdf(501), { total: 501 });
    expect(outcome).toBe("The PDF has more than 500 pages.");
    expect(constructed).toBe(false);
    expect(readyUpdates(updates)).toEqual([]);
  });

  it("refuses 501 actual pages declared as 100 (pdf.js would extract only 100), before pdf.js is loaded", async () => {
    const { outcome, updates, constructed } = await extractWith(buildSyntheticPdf({ kids: [501], count: 100 }), { total: 100 });
    expect(outcome).toBe("The PDF has more than 500 pages.");
    expect(constructed).toBe(false);
    expect(readyUpdates(updates)).toEqual([]);
    expect(updates.at(-1)?.values).toEqual({ processing_status: "failed" });
  });

  it("refuses 100 actual pages declared as 500", async () => {
    const { outcome, updates, constructed } = await extractWith(buildSyntheticPdf({ kids: [100], count: 500 }), { total: 100 });
    expect(outcome).toBe("The PDF page tree could not be verified.");
    expect(constructed).toBe(false);
    expect(readyUpdates(updates)).toEqual([]);
  });

  it("refuses a lower declared count hidden in an object stream of an encrypted file", async () => {
    const bytes = buildSyntheticPdf({ kids: [{ kids: [300] }, 201], count: 100 }, { objectStream: true, encryption: "aesv3-r6" });
    const { outcome, constructed } = await extractWith(bytes, { total: 100 });
    expect(outcome).toBe("The PDF has more than 500 pages.");
    expect(constructed).toBe(false);
  });

  it("refuses a linearized file whose /N understates the real pages, because pdf.js would report /N", async () => {
    const { outcome, updates, parser } = await extractWith(buildSyntheticPdf(4, { linearizedDeclaredPages: 1 }), { total: 1 });
    expect(outcome).toBe("The PDF page tree could not be verified.");
    expect(parser.getText).not.toHaveBeenCalled();
    expect(parser.destroy).toHaveBeenCalledTimes(1);
    expect(readyUpdates(updates)).toEqual([]);
  });

  it("refuses when pdf.js returns text for fewer pages than the verified tree holds", async () => {
    const { outcome, updates, parser } = await extractWith(buildSyntheticPdf(3), { total: 3, pages: 2 });
    expect(outcome).toBe("The PDF page tree could not be verified.");
    expect(parser.destroy).toHaveBeenCalledTimes(1);
    expect(readyUpdates(updates)).toEqual([]);
  });

  it("refuses when pdf.js reports fewer pages than the verified tree, without extracting text", async () => {
    const { outcome, parser } = await extractWith(buildSyntheticPdf(7), { total: 5 });
    expect(outcome).toBe("The PDF page tree could not be verified.");
    expect(parser.getText).not.toHaveBeenCalled();
  });

  it.each([
    ["missing page-tree children", { damage: "missing-kids" as const }],
    ["a /Kids that is not an array", { damage: "kids-not-array" as const }],
    ["a broken page-tree reference", { damage: "broken-kid-reference" as const }],
    ["a kid that is not a dictionary", { damage: "kid-not-dictionary" as const }],
    ["a circular page tree", { damage: "circular-reference" as const }],
    ["a repeated kid", { damage: "repeated-kid" as const }],
    ["a root without /Kids", { damage: "root-without-kids" as const }],
    ["a page whose object is marked free", { damage: "free-kid-object" as const }],
    ["a cross-reference entry pointing at another object", { damage: "wrong-object-at-offset" as const }],
    ["a catalog that is not a dictionary", { damage: "catalog-not-dictionary" as const }],
    ["no startxref", { damage: "no-startxref" as const }],
    ["a bad cross-reference offset", { damage: "bad-xref-offset" as const }],
  ])("refuses a malformed page tree (%s) before pdf.js is loaded, and never marks it ready", async (_label, options) => {
    const { outcome, updates, constructed } = await extractWith(buildSyntheticPdf({ kids: [{ kids: [3] }, 2] }, options), { total: 5 });
    expect(outcome).toBe("The PDF page tree could not be verified.");
    expect(constructed).toBe(false);
    expect(readyUpdates(updates)).toEqual([]);
    expect(updates.at(-1)?.values).toEqual({ processing_status: "failed" });
  });

  it("refuses bytes that are not a PDF at all with the page-tree failure", async () => {
    const { outcome, constructed } = await extractWith(Buffer.from("%PDF-1.7\nnot really a pdf\n"), { total: 1 });
    expect(outcome).toBe("The PDF page tree could not be verified.");
    expect(constructed).toBe(false);
  });

  it("still keeps the 1,000,000-character limit and buffer reuse on a verified PDF", async () => {
    await withFreshService(async ({ service, admin, pdfParse }) => {
      const { updates, storage } = recordUpdates(admin);
      await nextPdfParser(pdfParse, { total: 2, text: "h".repeat(1_000_001) });
      await expect(service.extractAndPersistDocumentText({ ...PDF_INPUT, fileBytes: new Uint8Array(buildSyntheticPdf(2)) })).rejects.toThrow(
        "The extracted text is longer than 1000000 characters.",
      );
      expect(storage.download).not.toHaveBeenCalled();
      expect(readyUpdates(updates)).toEqual([]);
    });
  });
});
