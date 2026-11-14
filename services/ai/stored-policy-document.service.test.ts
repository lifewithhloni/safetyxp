import { beforeEach, describe, expect, it, jest } from "@jest/globals";

// Recovery stage R2: validation of a policy document read back from Storage. supabaseAdmin is an
// in-memory fake (row reads and a streaming download that counts every download and chunk read).
// pdf-parse is mocked as in the other extraction suites (pdf.js cannot load in Jest); the page tree is
// verified for real on synthetic PDF bytes. No network, database or Storage writes.

jest.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: jest.fn(), storage: { from: jest.fn() } } }));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
jest.mock("pdfjs-dist/legacy/build/pdf.worker.mjs", () => {
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: {} };
  return { WorkerMessageHandler: {} };
});
const mockParsed: { data: Uint8Array[] } = { data: [] };
jest.mock("pdf-parse", () => ({
  PDFParse: jest.fn().mockImplementation((options: unknown) => {
    mockParsed.data.push(Buffer.from((options as { data: Uint8Array }).data));
    const text = "Synthetic stored policy text that is long enough to be saved as ready.";
    return {
      getInfo: jest.fn(async () => ({ total: 1 })),
      getText: jest.fn(async () => ({ total: 1, pages: [{ num: 1, text }], text })),
      destroy: jest.fn(async () => undefined),
    };
  }),
}));
// The structure table writes are covered by document-structure-persistence.service.test.ts.
jest.mock("@/services/ai/document-structure-persistence.service", () => ({
  ...jest.requireActual<typeof import("@/services/ai/document-structure-persistence.service")>("@/services/ai/document-structure-persistence.service"),
  removeStaleDocumentStructure: jest.fn(async () => undefined),
  persistDocumentStructure: jest.fn(async () => ({ status: "persisted", structureStatus: "ready", failureCode: null })),
}));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { POLICY_DOCUMENT_MAX_BYTES } from "@/lib/uploads/policy-document-upload-limits";
import { extractAndPersistDocumentText } from "./document-analysis.service";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "./document-signature.service";
import {
  downloadStoredPolicyDocument,
  loadStoredPolicyDocumentRecord,
  readValidatedStoredPolicyDocument,
  StoredPolicyDocumentError,
  validateStoredPolicyDocument,
  validateStoredPolicyDocumentPath,
  type StoredPolicyDocumentRecord,
} from "./stored-policy-document.service";
import { buildSyntheticPdf } from "@/test/fixtures/synthetic-pdf";

const COMPANY = "c0000000-0000-4000-8000-00000000000a";
const POLICY = "b0000000-0000-4000-8000-00000000000a";
const OTHER = "c0000000-0000-4000-8000-00000000000b";
const PDF = new Uint8Array(buildSyntheticPdf(1));

async function realDocx(): Promise<Uint8Array> {
  const JSZip = (await import("jszip" as string)).default ?? (await import("jszip" as string));
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic stored DOCX policy text, long enough to be useful.</w:t></w:r></w:p></w:body></w:document>`);
  return new Uint8Array(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

const code = (fn: () => unknown) => {
  try {
    fn();
    return "accepted";
  } catch (error) {
    expect(error).toBeInstanceOf(StoredPolicyDocumentError);
    return (error as StoredPolicyDocumentError).code;
  }
};
const asyncCode = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return "accepted";
  } catch (error) {
    expect(error).toBeInstanceOf(StoredPolicyDocumentError);
    return (error as StoredPolicyDocumentError).code;
  }
};

// ---------------------------------------------------------------------------------------------
// In-memory Supabase: row reads, policy_documents updates and a streaming Storage download
// ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
function fakeSupabase(state: { documents: Row[]; policies: Row[]; objects: Map<string, Uint8Array>; chunkSize?: number; downloadError?: boolean }) {
  const log = { downloads: [] as string[], chunksRead: 0, cancelled: 0, updates: [] as Row[] };
  const query = (rows: Row[]) => {
    const filters: Array<[string, unknown]> = [];
    const builder = {
      eq(column: string, value: unknown) {
        filters.push([column, value]);
        return builder;
      },
      then(resolve: (value: { data: Row[]; error: null }) => unknown, reject?: (reason: unknown) => unknown) {
        const data = rows.filter((row) => filters.every(([column, value]) => row[column] === value)).map((row) => ({ ...row }));
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      },
    };
    return builder;
  };
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => ({
    select: () => query(table === "policies" ? state.policies : state.documents),
    update: (values: Row) => ({
      eq: (_column: string, id: unknown) => ({
        select: async () => {
          log.updates.push(values);
          const row = state.documents.find((d) => d.id === id);
          if (row) Object.assign(row, values);
          return { data: row ? [{ id }] : [], error: null };
        },
      }),
    }),
  }));
  (supabaseAdmin.storage.from as unknown as jest.Mock).mockImplementation(() => ({
    download: (path: string) => ({
      asStream: async () => {
        log.downloads.push(path);
        const bytes = state.objects.get(path);
        if (state.downloadError || !bytes) return { data: null, error: { name: "StorageApiError", message: "Object not found", status: 404 } };
        const size = state.chunkSize ?? 64 * 1024;
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.length) return controller.close();
            log.chunksRead += 1;
            controller.enqueue(bytes.slice(offset, offset + size));
            offset += size;
          },
          cancel() {
            log.cancelled += 1;
          },
        });
        return { data: stream, error: null };
      },
    }),
  }));
  return log;
}

function record(overrides: Partial<StoredPolicyDocumentRecord> = {}, bytes: Uint8Array = PDF): StoredPolicyDocumentRecord {
  return { id: "doc-1", company_id: COMPANY, policy_id: POLICY, storage_path: `${COMPANY}/${POLICY}/policy.pdf`, file_name: "policy.pdf", file_type: PDF_MIME_TYPE, file_size: bytes.length, ...overrides };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockParsed.data = [];
});

// ---------------------------------------------------------------------------------------------
// Stored bytes
// ---------------------------------------------------------------------------------------------

describe("validateStoredPolicyDocument", () => {
  it("accepts a valid stored PDF and DOCX with the existing upload validator", async () => {
    expect(validateStoredPolicyDocument(PDF, { fileName: "policy.pdf", fileType: PDF_MIME_TYPE, fileSize: PDF.length })).toMatchObject({ format: "pdf" });
    const docx = await realDocx();
    expect(validateStoredPolicyDocument(docx, { fileName: "Procedure.DOCX", fileType: DOCX_MIME_TYPE, fileSize: docx.length })).toMatchObject({ format: "docx" });
  });

  it("refuses an empty file, a file over 4 MiB and a size that differs from file_size", () => {
    expect(code(() => validateStoredPolicyDocument(new Uint8Array(0), { fileName: "p.pdf", fileType: PDF_MIME_TYPE, fileSize: 0 }))).toBe("stored_file_empty");
    const big = new Uint8Array(POLICY_DOCUMENT_MAX_BYTES + 1);
    big.set(Buffer.from("%PDF-1.7\n"));
    expect(code(() => validateStoredPolicyDocument(big, { fileName: "p.pdf", fileType: PDF_MIME_TYPE, fileSize: big.length }))).toBe("stored_file_too_large");
    expect(code(() => validateStoredPolicyDocument(PDF, { fileName: "p.pdf", fileType: PDF_MIME_TYPE, fileSize: PDF.length + 1 }))).toBe("stored_file_size_mismatch");
    expect(code(() => validateStoredPolicyDocument(PDF, { fileName: "p.pdf", fileType: PDF_MIME_TYPE, fileSize: PDF.length - 1 }))).toBe("stored_file_size_mismatch");
  });

  it("refuses an invalid PDF signature, an invalid DOCX ZIP and an extension mismatch, keeping the validator's reason", async () => {
    const text = new Uint8Array(Buffer.from("Plain synthetic text, not a PDF at all."));
    const notPdf = (() => { try { validateStoredPolicyDocument(text, { fileName: "p.pdf", fileType: PDF_MIME_TYPE, fileSize: text.length }); } catch (e) { return e as StoredPolicyDocumentError; } })();
    expect(notPdf).toMatchObject({ code: "stored_signature_invalid", signatureReason: "unrecognized_format" });

    const brokenZip = new Uint8Array(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("not really a zip archive")]));
    const zip = (() => { try { validateStoredPolicyDocument(brokenZip, { fileName: "p.docx", fileType: DOCX_MIME_TYPE, fileSize: brokenZip.length }); } catch (e) { return e as StoredPolicyDocumentError; } })();
    expect(zip).toMatchObject({ code: "stored_signature_invalid", signatureReason: "invalid_docx" });

    const mismatch = (() => { try { validateStoredPolicyDocument(PDF, { fileName: "policy.docx", fileType: PDF_MIME_TYPE, fileSize: PDF.length }); } catch (e) { return e as StoredPolicyDocumentError; } })();
    expect(mismatch).toMatchObject({ code: "stored_signature_invalid", signatureReason: "extension_mismatch" });
  });

  it("refuses bytes whose detected type is not the recorded file_type", async () => {
    expect(code(() => validateStoredPolicyDocument(PDF, { fileName: "p.pdf", fileType: DOCX_MIME_TYPE, fileSize: PDF.length }))).toBe("stored_type_mismatch");
    const docx = await realDocx();
    expect(code(() => validateStoredPolicyDocument(docx, { fileName: "p.docx", fileType: PDF_MIME_TYPE, fileSize: docx.length }))).toBe("stored_type_mismatch");
  });

  it("uses fixed, content-free messages", () => {
    const secret = new Uint8Array(Buffer.from("SECRET policy wording that must never appear in an error."));
    try {
      validateStoredPolicyDocument(secret, { fileName: "p.pdf", fileType: PDF_MIME_TYPE, fileSize: secret.length });
    } catch (error) {
      expect((error as Error).message).toBe("The stored policy document failed validation (stored_signature_invalid).");
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Storage path
// ---------------------------------------------------------------------------------------------

describe("validateStoredPolicyDocumentPath", () => {
  const owner = { companyId: COMPANY, policyId: POLICY };

  it("accepts exactly {company_id}/{policy_id}/{object name}", () => {
    expect(validateStoredPolicyDocumentPath(`${COMPANY}/${POLICY}/fire_safety-v2.pdf`, owner)).toBe(`${COMPANY}/${POLICY}/fire_safety-v2.pdf`);
  });

  it.each([
    ["the wrong company prefix", `${OTHER}/${POLICY}/policy.pdf`],
    ["the wrong policy prefix", `${COMPANY}/${OTHER}/policy.pdf`],
    ["a traversal object name", `${COMPANY}/${POLICY}/..`],
    ["a dot object name", `${COMPANY}/${POLICY}/.`],
    ["a traversal segment", `${COMPANY}/../${POLICY}/policy.pdf`],
    ["a nested path", `${COMPANY}/${POLICY}/sub/policy.pdf`],
    ["a missing object name", `${COMPANY}/${POLICY}/`],
    ["only two segments", `${COMPANY}/policy.pdf`],
    ["a leading slash", `/${COMPANY}/${POLICY}/policy.pdf`],
    ["a backslash", `${COMPANY}\\${POLICY}\\policy.pdf`],
    ["surrounding whitespace", ` ${COMPANY}/${POLICY}/policy.pdf`],
    ["a space in the object name", `${COMPANY}/${POLICY}/fire safety.pdf`],
    ["the security-script format", `company/${COMPANY}/policy.pdf`],
    ["an empty path", ""],
    ["a non-string path", null],
  ])("refuses %s", (_label, path) => {
    expect(code(() => validateStoredPolicyDocumentPath(path, owner))).toBe("stored_path_invalid");
  });

  it("refuses when the owner itself is missing", () => {
    expect(code(() => validateStoredPolicyDocumentPath(`${COMPANY}/${POLICY}/p.pdf`, { companyId: "", policyId: POLICY }))).toBe("stored_path_invalid");
  });
});

// ---------------------------------------------------------------------------------------------
// Download (once, streamed, capped) and validation
// ---------------------------------------------------------------------------------------------

describe("downloadStoredPolicyDocument", () => {
  it("downloads once and returns exactly the validated bytes", async () => {
    const r = record();
    const log = fakeSupabase({ documents: [], policies: [], objects: new Map([[r.storage_path, PDF]]), chunkSize: 300 });
    const bytes = await downloadStoredPolicyDocument(r);
    expect(Buffer.from(bytes).equals(Buffer.from(PDF))).toBe(true);
    expect(log.downloads).toEqual([r.storage_path]);
  });

  it("reports a missing Storage object as stored_download_failed", async () => {
    const log = fakeSupabase({ documents: [], policies: [], objects: new Map() });
    expect(await asyncCode(downloadStoredPolicyDocument(record()))).toBe("stored_download_failed");
    expect(log.downloads).toHaveLength(1);
  });

  it("stops reading a stored object as soon as it passes 4 MiB, and cancels the stream", async () => {
    const big = new Uint8Array(POLICY_DOCUMENT_MAX_BYTES * 2);
    big.set(Buffer.from("%PDF-1.7\n"));
    const r = record({ file_size: POLICY_DOCUMENT_MAX_BYTES }, big);
    const log = fakeSupabase({ documents: [], policies: [], objects: new Map([[r.storage_path, big]]), chunkSize: 1024 * 1024 });
    expect(await asyncCode(downloadStoredPolicyDocument(r))).toBe("stored_file_too_large");
    // The reader consumes 5 chunks (4 MiB, then the first byte past it); the stream may pull one more
    // ahead into its queue (default high-water mark). The other 2 of the 8 MiB are never produced.
    expect(log.chunksRead).toBeGreaterThanOrEqual(5);
    expect(log.chunksRead).toBeLessThanOrEqual(6);
    expect(log.cancelled).toBe(1);
  });

  it("refuses stored bytes whose length differs from file_size", async () => {
    const r = record({ file_size: PDF.length + 10 });
    fakeSupabase({ documents: [], policies: [], objects: new Map([[r.storage_path, PDF]]) });
    expect(await asyncCode(downloadStoredPolicyDocument(r))).toBe("stored_file_size_mismatch");
  });

  it("refuses a replaced object of another type", async () => {
    const docx = await realDocx();
    const r = record({ file_size: docx.length });
    fakeSupabase({ documents: [], policies: [], objects: new Map([[r.storage_path, docx]]) });
    // A ZIP-based document stored under a .pdf name fails the existing validator's extension check.
    expect(await asyncCode(downloadStoredPolicyDocument(r))).toBe("stored_signature_invalid");
  });

  it.each([
    ["an unusable file_size", { file_size: 0 }],
    ["a file_size over 4 MiB", { file_size: POLICY_DOCUMENT_MAX_BYTES + 1 }],
    ["an unsupported file_type", { file_type: "text/plain" }],
    ["a missing file_name", { file_name: "" }],
  ])("refuses %s before any download", async (_label, overrides) => {
    const log = fakeSupabase({ documents: [], policies: [], objects: new Map([[record().storage_path, PDF]]) });
    expect(await asyncCode(downloadStoredPolicyDocument(record(overrides as Partial<StoredPolicyDocumentRecord>)))).toBe("stored_record_invalid");
    expect(log.downloads).toEqual([]);
  });

  it.each([
    ["the wrong company prefix", `${OTHER}/${POLICY}/policy.pdf`],
    ["the wrong policy prefix", `${COMPANY}/${OTHER}/policy.pdf`],
    ["path traversal", `${COMPANY}/${POLICY}/../policy.pdf`],
  ])("refuses %s before any download", async (_label, storagePath) => {
    const log = fakeSupabase({ documents: [], policies: [], objects: new Map([[storagePath, PDF]]) });
    expect(await asyncCode(downloadStoredPolicyDocument(record({ storage_path: storagePath })))).toBe("stored_path_invalid");
    expect(log.downloads).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Record lookup (database values only)
// ---------------------------------------------------------------------------------------------

describe("loadStoredPolicyDocumentRecord / readValidatedStoredPolicyDocument", () => {
  const docRow = () => ({ ...record() });

  it("loads the row and confirms its policy belongs to the same company", async () => {
    fakeSupabase({ documents: [docRow()], policies: [{ id: POLICY, company_id: COMPANY }], objects: new Map() });
    await expect(loadStoredPolicyDocumentRecord("doc-1")).resolves.toMatchObject({ company_id: COMPANY, policy_id: POLICY, file_size: PDF.length });
  });

  it("refuses an unknown document and a policy of another company", async () => {
    fakeSupabase({ documents: [], policies: [{ id: POLICY, company_id: COMPANY }], objects: new Map() });
    expect(await asyncCode(loadStoredPolicyDocumentRecord("doc-1"))).toBe("stored_document_not_found");
    fakeSupabase({ documents: [docRow()], policies: [{ id: POLICY, company_id: OTHER }], objects: new Map() });
    expect(await asyncCode(loadStoredPolicyDocumentRecord("doc-1"))).toBe("stored_policy_mismatch");
  });

  it.each([
    ["another storage path", { storagePath: `${COMPANY}/${POLICY}/other.pdf`, fileType: PDF_MIME_TYPE }],
    ["another file type", { storagePath: `${COMPANY}/${POLICY}/policy.pdf`, fileType: DOCX_MIME_TYPE }],
  ])("refuses a caller that passes %s than the row, without downloading", async (_label, input) => {
    const log = fakeSupabase({ documents: [docRow()], policies: [{ id: POLICY, company_id: COMPANY }], objects: new Map([[record().storage_path, PDF]]) });
    expect(await asyncCode(readValidatedStoredPolicyDocument({ policyDocumentId: "doc-1", ...input }))).toBe("stored_record_mismatch");
    expect(log.downloads).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Integration: extractAndPersistDocumentText without caller bytes
// ---------------------------------------------------------------------------------------------

describe("extractAndPersistDocumentText reading from Storage", () => {
  const extract = () => extractAndPersistDocumentText({ policyDocumentId: "doc-1", storagePath: `${COMPANY}/${POLICY}/policy.pdf`, fileType: PDF_MIME_TYPE });

  it("passes exactly the validated bytes to extraction, after one download", async () => {
    const log = fakeSupabase({ documents: [{ ...record(), processing_status: "queued" }], policies: [{ id: POLICY, company_id: COMPANY }], objects: new Map([[record().storage_path, PDF]]) });
    const outcome = await extract();
    expect(log.downloads).toHaveLength(1);
    expect(mockParsed.data).toHaveLength(1);
    expect(Buffer.from(mockParsed.data[0]).equals(Buffer.from(PDF))).toBe(true);
    expect(outcome.extraction.extractionVersion).toBe(2);
    expect(log.updates.map((u) => u.processing_status)).toEqual(["extracting", "ready"]);
  });

  it.each([
    ["a replaced object of another size", (bytes: Uint8Array) => ({ objects: new Map([[record().storage_path, Buffer.concat([Buffer.from(bytes), Buffer.from("x")])]]) })],
    ["a missing Storage object", () => ({ objects: new Map<string, Uint8Array>() })],
  ])("fails safely before any parsing for %s", async (_label, setup) => {
    const extra = setup(PDF);
    const log = fakeSupabase({ documents: [{ ...record(), processing_status: "queued" }], policies: [{ id: POLICY, company_id: COMPANY }], ...extra });
    await expect(extract()).rejects.toThrow(/^The stored policy document failed validation \(stored_[a-z_]+\)\.$/);
    expect(mockParsed.data).toEqual([]);
    expect(log.updates.map((u) => u.processing_status)).toEqual(["extracting", "failed"]);
    expect(log.downloads.length).toBeLessThanOrEqual(1);
  });

  it("fails before downloading when the row's path is not canonical, and reports no file content", async () => {
    const forged = record({ storage_path: `${OTHER}/${POLICY}/policy.pdf` });
    const log = fakeSupabase({ documents: [{ ...forged, processing_status: "queued" }], policies: [{ id: POLICY, company_id: COMPANY }], objects: new Map([[forged.storage_path, PDF]]) });
    await expect(extractAndPersistDocumentText({ policyDocumentId: "doc-1", storagePath: forged.storage_path, fileType: PDF_MIME_TYPE }))
      .rejects.toThrow("The stored policy document failed validation (stored_path_invalid).");
    expect(log.downloads).toEqual([]);
    expect(mockParsed.data).toEqual([]);
    expect(JSON.stringify((reportServerError as jest.Mock).mock.calls)).not.toContain("Synthetic stored policy text");
  });

  it("does not touch Storage at all when the caller supplies the bytes (upload path unchanged)", async () => {
    const log = fakeSupabase({ documents: [{ ...record(), processing_status: "queued" }], policies: [], objects: new Map() });
    await extractAndPersistDocumentText({ policyDocumentId: "doc-1", storagePath: record().storage_path, fileType: PDF_MIME_TYPE, fileBytes: PDF });
    expect(log.downloads).toEqual([]);
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(Buffer.from(mockParsed.data[0]).equals(Buffer.from(PDF))).toBe(true);
  });
});
