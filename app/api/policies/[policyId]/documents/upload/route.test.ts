import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

const requireAuthenticatedRole = jest.fn() as jest.MockedFunction<
  () => Promise<{ profile: { id: string; company_id: string; role: string } | null; response: Response | null }>
>;
const enforceRateLimit = jest.fn(() => null) as jest.MockedFunction<() => null>;
const enforceSameOriginForMutations = jest.fn(() => null) as jest.MockedFunction<() => null>;
const reportUnexpectedApiError = jest.fn() as jest.MockedFunction<(error: unknown, operation: string) => void>;
const safeErrorResponse = jest.fn((status: number, message: string) =>
  Response.json({ error: message }, { status })
) as jest.MockedFunction<(status: number, message: string) => Response>;
const safeForbiddenOrNotFound = jest.fn(() =>
  Response.json({ error: "Not found." }, { status: 404 })
) as jest.MockedFunction<() => Response>;

const supabaseAdmin = {
  from: jest.fn() as jest.MockedFunction<(table: string) => unknown>,
  storage: {
    from: jest.fn() as jest.MockedFunction<(bucket: string) => unknown>,
  },
};
const extractAndPersistDocumentText = jest.fn() as jest.MockedFunction<() => Promise<{ text: string }>>;
const createAiGenerationJob = jest.fn() as jest.MockedFunction<() => Promise<{ jobId: string }>>;

jest.mock("@/lib/security/api-security", () => ({
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
  reportUnexpectedApiError,
  safeErrorResponse,
  safeForbiddenOrNotFound,
}));

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin,
}));

jest.mock("@/services/ai/document-analysis.service", () => ({
  extractAndPersistDocumentText,
  SUPPORTED_MIME_TYPES: new Set([
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ]),
}));

jest.mock("@/services/ai/ai-job.service", () => ({
  createAiGenerationJob,
}));

import { POST } from "./route";
import { DocumentExtractionError } from "@/lib/uploads/document-extraction-failure";
import { StorageApiError, StorageUnknownError } from "@supabase/storage-js";
import {
  PLATFORM_REQUEST_BODY_LIMIT_BYTES,
  POLICY_DOCUMENT_MAX_BYTES,
  POLICY_DOCUMENT_MAX_REQUEST_BYTES,
} from "@/lib/uploads/policy-document-upload-limits";

function makeUploadRequest(file: File) {
  const formData = new FormData();
  formData.set("file", file);
  return new NextRequest("https://example.com/api/policies/policy-1/documents/upload", {
    method: "POST",
    headers: {
      origin: "https://example.com",
      host: "example.com",
      "x-forwarded-for": "203.0.113.11",
    },
    body: formData,
  });
}

// Synthetic fixtures with real file signatures: the route now checks the bytes, not just the name and MIME type.
const SYNTHETIC_PDF = "%PDF-1.7\nsynthetic-policy-body\n%%EOF\n";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

async function syntheticDocx(options: { withDocumentXml?: boolean } = {}) {
  const JSZip = (await import("jszip" as string)).default ?? (await import("jszip" as string));
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  if (options.withDocumentXml !== false) {
    zip.file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>');
  }
  return new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

function makePolicyQuery(data: Record<string, unknown> | null) {
  return {
    select: jest.fn().mockReturnThis() as jest.MockedFunction<() => unknown>,
    eq: jest.fn().mockReturnThis() as jest.MockedFunction<() => unknown>,
    maybeSingle: jest.fn(async () => ({ data, error: null })) as jest.MockedFunction<() => Promise<{ data: Record<string, unknown> | null; error: null }>>,
  };
}

describe("policy document upload route contract", () => {
  const adminProfile = { id: "admin-1", company_id: "company-a", role: "admin" };

  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthenticatedRole.mockReset();
    supabaseAdmin.from.mockReset();
    supabaseAdmin.storage.from.mockReset();
    extractAndPersistDocumentText.mockReset();
    createAiGenerationJob.mockReset();
    reportUnexpectedApiError.mockReset();
  });

  it("returns the existing 401 for unauthenticated requests without touching Storage or extraction", async () => {
    requireAuthenticatedRole.mockResolvedValue({
      profile: null,
      response: safeErrorResponse(401, "Unauthorized."),
    });

    const file = new File(["hello"], "policy.pdf", { type: "application/pdf" });
    const response = await POST(makeUploadRequest(file), { params: Promise.resolve({ policyId: "policy-1" }) });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized." });
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("returns the existing forbidden contract for unauthorized roles", async () => {
    requireAuthenticatedRole.mockResolvedValue({
      profile: null,
      response: safeErrorResponse(403, "Forbidden."),
    });

    const file = new File(["hello"], "policy.pdf", { type: "application/pdf" });
    const response = await POST(makeUploadRequest(file), { params: Promise.resolve({ policyId: "policy-1" }) });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Forbidden." });
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
  });

  it("blocks cross-company upload attempts before Storage or extraction starts", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    supabaseAdmin.from.mockImplementation((table: string) => {
      if (table === "policies") {
        return makePolicyQuery(null);
      }
      return { insert: jest.fn() };
    });

    const file = new File(["hello"], "policy.pdf", { type: "application/pdf" });
    const response = await POST(makeUploadRequest(file), { params: Promise.resolve({ policyId: "policy-1" }) });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found." });
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
  });

  it("returns current validation responses for invalid MIME, empty, and oversized files", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    supabaseAdmin.from.mockImplementation((table: string) => {
      if (table === "policies") {
        return makePolicyQuery({ id: "policy-1", company_id: "company-a", title: "Policy A" });
      }
      return { insert: jest.fn() };
    });

    const unsupported = new File(["hello"], "policy.txt", { type: "text/plain" });
    const unsupportedResponse = await POST(makeUploadRequest(unsupported), { params: Promise.resolve({ policyId: "policy-1" }) });
    expect(unsupportedResponse.status).toBe(415);
    await expect(unsupportedResponse.json()).resolves.toEqual({ error: "Unsupported file type. Only PDF and DOCX are accepted." });

    const emptyFile = new File([""], "empty.pdf", { type: "application/pdf" });
    const emptyResponse = await POST(makeUploadRequest(emptyFile), { params: Promise.resolve({ policyId: "policy-1" }) });
    expect(emptyResponse.status).toBe(400);
    await expect(emptyResponse.json()).resolves.toEqual({ error: "Uploaded file is empty." });

    const oversized = new File([new Uint8Array(4 * 1024 * 1024 + 1)], "large.pdf", { type: "application/pdf" });
    const oversizedResponse = await POST(makeUploadRequest(oversized), { params: Promise.resolve({ policyId: "policy-1" }) });
    expect(oversizedResponse.status).toBe(413);
    await expect(oversizedResponse.json()).resolves.toEqual({ error: "The file is larger than the 4 MB limit." });

    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
  });

  it("performs a valid authorized upload, extraction, and generation trigger using the existing contract", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    supabaseAdmin.from.mockImplementation((table: string) => {
      if (table === "policies") {
        return makePolicyQuery({ id: "policy-1", company_id: "company-a", title: "Policy A" });
      }
      if (table === "policy_documents") {
        return {
          insert: jest.fn(async () => ({ error: null })) as jest.MockedFunction<() => Promise<{ error: null }>>,
        };
      }
      return { insert: jest.fn() };
    });

    const storageUpload = jest.fn<() => Promise<{ error: null }>>(async () => ({ error: null }));
    supabaseAdmin.storage.from.mockReturnValue({
      upload: storageUpload,
      remove: jest.fn<() => Promise<{ error: null }>>(async () => ({ error: null })),
    });
    extractAndPersistDocumentText.mockImplementation(async () => ({ text: "Extracted policy text with enough content to indicate it is valid." }));
    createAiGenerationJob.mockImplementation(async () => ({ jobId: "job-100" }));

    const file = new File([SYNTHETIC_PDF], "policy.pdf", { type: "application/pdf" });
    const response = await POST(makeUploadRequest(file), { params: Promise.resolve({ policyId: "policy-1" }) });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      success: true,
      documentId: expect.any(String),
      jobId: "job-100",
      extractionStatus: "ready",
    });
    expect(supabaseAdmin.storage.from).toHaveBeenCalledWith("policy-documents");
    expect(storageUpload).toHaveBeenCalledTimes(1);
    expect(extractAndPersistDocumentText).toHaveBeenCalledTimes(1);
    expect(createAiGenerationJob).toHaveBeenCalledTimes(1);
    // Upload never requests paid generation; the job is held until /api/ai/generate is called.
    expect(createAiGenerationJob).toHaveBeenCalledWith(expect.objectContaining({ requestGeneration: false }));
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  });

  it("surfaces storage failures with the current safe response and no sensitive storage payload to Sentry", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    supabaseAdmin.from.mockImplementation((table: string) => {
      if (table === "policies") {
        return makePolicyQuery({ id: "policy-1", company_id: "company-a", title: "Policy A" });
      }
      return { insert: jest.fn() };
    });
    supabaseAdmin.storage.from.mockReturnValue({
      upload: jest.fn<() => Promise<{ error: { message: string } }>>(async () => ({ error: { message: "storage failed" } })),
      remove: jest.fn(),
    });

    const file = new File([SYNTHETIC_PDF], "policy.pdf", { type: "application/pdf" });
    const response = await POST(makeUploadRequest(file), { params: Promise.resolve({ policyId: "policy-1" }) });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Document upload failed." });
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
    expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
  });

  it("does not duplicate Sentry reporting when extraction fails; the extraction boundary owns that event", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    supabaseAdmin.from.mockImplementation((table: string) => {
      if (table === "policies") {
        return makePolicyQuery({ id: "policy-1", company_id: "company-a", title: "Policy A" });
      }
      if (table === "policy_documents") {
        return {
          insert: jest.fn(async () => ({ error: null })) as jest.MockedFunction<() => Promise<{ error: null }>>,
        };
      }
      return { insert: jest.fn() };
    });
    supabaseAdmin.storage.from.mockReturnValue({
      upload: jest.fn<() => Promise<{ error: null }>>(async () => ({ error: null })),
      remove: jest.fn<() => Promise<{ error: null }>>(async () => ({ error: null })),
    });
    extractAndPersistDocumentText.mockImplementation(async () => {
      throw new Error("Extraction failed.");
    });
    createAiGenerationJob.mockImplementation(async () => ({ jobId: "job-789" }));

    const file = new File([SYNTHETIC_PDF], "policy.pdf", { type: "application/pdf" });
    const response = await POST(makeUploadRequest(file), { params: Promise.resolve({ policyId: "policy-1" }) });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      success: true,
      documentId: expect.any(String),
      jobId: null,
      extractionStatus: "failed",
    });
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
    // S3: a document whose extraction failed gets no held job.
    expect(createAiGenerationJob).not.toHaveBeenCalled();
  });

  it("keeps Sentry payloads free of file metadata, storage paths, body text, and identity values", async () => {
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    supabaseAdmin.from.mockImplementation((table: string) => {
      if (table === "policies") {
        return makePolicyQuery({ id: "policy-1", company_id: "company-a", title: "Policy A" });
      }
      if (table === "policy_documents") {
        return {
          insert: jest.fn(async () => ({ error: null })) as jest.MockedFunction<() => Promise<{ error: null }>>,
        };
      }
      return { insert: jest.fn() };
    });
    supabaseAdmin.storage.from.mockReturnValue({
      upload: jest.fn<() => Promise<{ error: null }>>(async () => ({ error: null })),
      remove: jest.fn<() => Promise<{ error: null }>>(async () => ({ error: null })),
    });
    extractAndPersistDocumentText.mockImplementation(async () => ({ text: "This is extracted text" }));
    createAiGenerationJob.mockImplementation(async () => {
      throw new Error("Job creation failed.");
    });

    const file = new File([SYNTHETIC_PDF], "super-sensitive-policy.pdf", { type: "application/pdf" });
    const response = await POST(makeUploadRequest(file), { params: Promise.resolve({ policyId: "policy-1" }) });

    // S3: the document is stored and ready, so the upload succeeded; the response says no job was created.
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      success: true,
      documentId: expect.any(String),
      jobId: null,
      extractionStatus: "ready",
      jobStatus: "not_created",
      message: "The document was uploaded and its text extracted, but it could not be prepared for AI generation. You can still request AI generation for it.",
    });
    expect(reportUnexpectedApiError).toHaveBeenCalledTimes(1);
    const [error, operation] = reportUnexpectedApiError.mock.calls[0];
    expect(operation).toBe("create_held_ai_job_after_upload");
    expect(JSON.stringify(error)).not.toContain("super-sensitive-policy.pdf");
    expect(JSON.stringify(error)).not.toContain("company-a");
    expect(JSON.stringify(error)).not.toContain("admin-1");
    expect(JSON.stringify(error)).not.toContain("policy-1");
    expect(JSON.stringify(error)).not.toContain("synthetic-policy-body");
    expect(JSON.stringify(error)).not.toContain("This is extracted text");
    expect(JSON.stringify(error)).not.toContain("file");
  });
});

describe("policy document upload route — file signature validation (E2.3.2.4 S1)", () => {
  const adminProfile = { id: "admin-1", company_id: "company-a", role: "admin" };
  const params = { params: Promise.resolve({ policyId: "policy-1" }) };

  function arrange() {
    const insert = jest.fn(async () => ({ error: null })) as jest.MockedFunction<(row: Record<string, unknown>) => Promise<{ error: null }>>;
    const upload = jest.fn(async () => ({ error: null })) as jest.MockedFunction<(path: string, body: unknown, options: { contentType: string; upsert: boolean }) => Promise<{ error: null }>>;
    requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
    supabaseAdmin.from.mockImplementation((table: string) => {
      if (table === "policies") return makePolicyQuery({ id: "policy-1", company_id: "company-a", title: "Policy A" });
      if (table === "policy_documents") return { insert };
      return { insert: jest.fn() };
    });
    supabaseAdmin.storage.from.mockReturnValue({ upload, remove: jest.fn(async () => ({ error: null })) });
    extractAndPersistDocumentText.mockImplementation(async () => ({ text: "Extracted synthetic policy text that is long enough." }));
    createAiGenerationJob.mockImplementation(async () => ({ jobId: "job-s1" }));
    return { insert, upload };
  }

  function expectNothingStoredOrQueued(mocks: ReturnType<typeof arrange>) {
    expect(supabaseAdmin.storage.from).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
    expect(createAiGenerationJob).not.toHaveBeenCalled();
    expect(reportUnexpectedApiError).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthenticatedRole.mockReset();
    supabaseAdmin.from.mockReset();
    supabaseAdmin.storage.from.mockReset();
    extractAndPersistDocumentText.mockReset();
    createAiGenerationJob.mockReset();
    reportUnexpectedApiError.mockReset();
  });

  it("rejects a text file renamed .pdf with 415 and creates no Storage object, row, extraction or job", async () => {
    const mocks = arrange();
    const response = await POST(makeUploadRequest(new File(["Plain text, not a PDF."], "policy.pdf", { type: "application/pdf" })), params);

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({ error: "The file is not a valid PDF or DOCX document." });
    expectNothingStoredOrQueued(mocks);
  });

  it("rejects an arbitrary ZIP renamed .docx (no word/document.xml) with 415 and stores nothing", async () => {
    const mocks = arrange();
    const zipBytes = await syntheticDocx({ withDocumentXml: false });
    const response = await POST(makeUploadRequest(new File([zipBytes], "policy.docx", { type: DOCX_MIME })), params);

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({ error: "The file is not a valid PDF or DOCX document." });
    expectNothingStoredOrQueued(mocks);
  });

  it("rejects PDF bytes uploaded with a .docx name with 415 and stores nothing", async () => {
    const mocks = arrange();
    const response = await POST(makeUploadRequest(new File([SYNTHETIC_PDF], "policy.docx", { type: DOCX_MIME })), params);

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({
      error: "The file extension does not match the file content. Use .pdf for PDF files and .docx for Word documents.",
    });
    expectNothingStoredOrQueued(mocks);
  });

  it("does not expose parser details in the rejection message", async () => {
    arrange();
    const response = await POST(makeUploadRequest(new File([await syntheticDocx({ withDocumentXml: false })], "policy.docx", { type: DOCX_MIME })), params);
    const body = JSON.stringify(await response.json());
    expect(body).not.toMatch(/central directory|word\/document\.xml|Content_Types|checksum|inflate/i);
  });

  it("sends a valid PDF through the existing workflow and stores it with the detected PDF type", async () => {
    const mocks = arrange();
    const response = await POST(makeUploadRequest(new File([SYNTHETIC_PDF], "policy.pdf", { type: "application/pdf" })), params);

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ success: true, documentId: expect.any(String), jobId: "job-s1", extractionStatus: "ready" });
    expect(mocks.upload).toHaveBeenCalledWith("company-a/policy-1/policy.pdf", expect.anything(), { contentType: "application/pdf", upsert: false });
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ file_type: "application/pdf", storage_path: "company-a/policy-1/policy.pdf", company_id: "company-a", policy_id: "policy-1" }));
    expect(extractAndPersistDocumentText).toHaveBeenCalledWith(expect.objectContaining({ fileType: "application/pdf", storagePath: "company-a/policy-1/policy.pdf" }));
    expect(createAiGenerationJob).toHaveBeenCalledWith(expect.objectContaining({ requestGeneration: false }));
  });

  it("sends a valid DOCX through the existing workflow and stores it with the detected DOCX type", async () => {
    const mocks = arrange();
    const response = await POST(makeUploadRequest(new File([await syntheticDocx()], "procedure.docx", { type: DOCX_MIME })), params);

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ success: true, documentId: expect.any(String), jobId: "job-s1", extractionStatus: "ready" });
    expect(mocks.upload).toHaveBeenCalledWith("company-a/policy-1/procedure.docx", expect.anything(), { contentType: DOCX_MIME, upsert: false });
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ file_type: DOCX_MIME }));
    expect(extractAndPersistDocumentText).toHaveBeenCalledWith(expect.objectContaining({ fileType: DOCX_MIME }));
  });

  it("does not trust the browser MIME type: DOCX bytes declared as application/pdf are stored as DOCX", async () => {
    const mocks = arrange();
    const response = await POST(makeUploadRequest(new File([await syntheticDocx()], "procedure.docx", { type: "application/pdf" })), params);

    expect(response.status).toBe(201);
    expect(mocks.upload).toHaveBeenCalledWith(expect.any(String), expect.anything(), { contentType: DOCX_MIME, upsert: false });
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ file_type: DOCX_MIME }));
  });

  it("still applies authentication and company isolation before reading the file", async () => {
    const mocks = arrange();
    supabaseAdmin.from.mockImplementation((table: string) => (table === "policies" ? makePolicyQuery(null) : { insert: mocks.insert }));
    const response = await POST(makeUploadRequest(new File([SYNTHETIC_PDF], "policy.pdf", { type: "application/pdf" })), params);

    expect(response.status).toBe(404);
    expectNothingStoredOrQueued(mocks);
  });

  describe("upload size limit (E2.3.2.4 S2)", () => {
    const TOO_LARGE = { error: "The file is larger than the 4 MB limit." };

    /** A signature-valid synthetic PDF of exactly `size` bytes. */
    function pdfOfSize(size: number) {
      const bytes = new Uint8Array(size).fill(0x20);
      bytes.set(new TextEncoder().encode(SYNTHETIC_PDF), 0);
      return new File([bytes], "policy.pdf", { type: "application/pdf" });
    }

    /** The exact bytes and Content-Type a client sends for this FormData. */
    async function encodeMultipart(formData: FormData) {
      const encoded = new Request("https://example.com/", { method: "POST", body: formData });
      return { bytes: new Uint8Array(await encoded.arrayBuffer()), contentType: encoded.headers.get("content-type") ?? "" };
    }

    function rawRequest(body: BodyInit | ReadableStream<Uint8Array>, headers: Record<string, string>) {
      return new NextRequest("https://example.com/api/policies/policy-1/documents/upload", {
        method: "POST",
        headers: { origin: "https://example.com", host: "example.com", "x-forwarded-for": "203.0.113.12", ...headers },
        body,
        duplex: "half",
      } as ConstructorParameters<typeof NextRequest>[1]);
    }

    it("uses exactly 4 MiB as the file limit, and a request ceiling below the 4.5 MB platform limit", () => {
      expect(POLICY_DOCUMENT_MAX_BYTES).toBe(4 * 1024 * 1024);
      expect(POLICY_DOCUMENT_MAX_REQUEST_BYTES).toBeGreaterThan(POLICY_DOCUMENT_MAX_BYTES);
      expect(POLICY_DOCUMENT_MAX_REQUEST_BYTES).toBeLessThan(PLATFORM_REQUEST_BODY_LIMIT_BYTES);
      expect(PLATFORM_REQUEST_BODY_LIMIT_BYTES).toBe(4_500_000);
    });

    it("keeps a maximum-size file's multipart request inside the route ceiling and the platform limit, even with a long non-ASCII name", async () => {
      const longName = `${"安全手順-".repeat(40)}.pdf`;
      const formData = new FormData();
      formData.set("file", new File([new Uint8Array(POLICY_DOCUMENT_MAX_BYTES)], longName, { type: "application/pdf" }));
      const { bytes } = await encodeMultipart(formData);

      const overhead = bytes.byteLength - POLICY_DOCUMENT_MAX_BYTES;
      expect(overhead).toBeGreaterThan(0);
      expect(overhead).toBeLessThan(4 * 1024);
      expect(bytes.byteLength).toBeLessThanOrEqual(POLICY_DOCUMENT_MAX_REQUEST_BYTES);
      expect(bytes.byteLength).toBeLessThan(PLATFORM_REQUEST_BODY_LIMIT_BYTES);
    });

    it("accepts a file just below 4 MiB", async () => {
      const mocks = arrange();
      const response = await POST(makeUploadRequest(pdfOfSize(POLICY_DOCUMENT_MAX_BYTES - 1)), params);

      expect(response.status).toBe(201);
      expect(mocks.upload).toHaveBeenCalledTimes(1);
      expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ file_size: POLICY_DOCUMENT_MAX_BYTES - 1, file_type: "application/pdf" }));
    });

    it("accepts a file of exactly 4 MiB", async () => {
      const mocks = arrange();
      const response = await POST(makeUploadRequest(pdfOfSize(POLICY_DOCUMENT_MAX_BYTES)), params);

      expect(response.status).toBe(201);
      expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ file_size: POLICY_DOCUMENT_MAX_BYTES }));
    });

    it("refuses a file one byte over 4 MiB with 413 and stores, records and queues nothing", async () => {
      const mocks = arrange();
      const response = await POST(makeUploadRequest(pdfOfSize(POLICY_DOCUMENT_MAX_BYTES + 1)), params);

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual(TOO_LARGE);
      expectNothingStoredOrQueued(mocks);
    });

    it("refuses a request whose declared Content-Length exceeds the ceiling before reading the body", async () => {
      const mocks = arrange();
      let pulled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled = true;
          controller.close();
        },
      }, { highWaterMark: 0 });
      const response = await POST(
        rawRequest(body, { "content-type": "multipart/form-data; boundary=x", "content-length": String(POLICY_DOCUMENT_MAX_REQUEST_BYTES + 1) }),
        params,
      );

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual(TOO_LARGE);
      expect(pulled).toBe(false);
      expectNothingStoredOrQueued(mocks);
    });

    it("stops reading a body with no Content-Length once it passes the ceiling, and returns 413", async () => {
      const mocks = arrange();
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += chunk.byteLength;
          controller.enqueue(chunk);
          if (sent > 50 * 1024 * 1024) controller.close();
        },
      });
      const response = await POST(rawRequest(body, { "content-type": "multipart/form-data; boundary=x" }), params);

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual(TOO_LARGE);
      expect(sent).toBeLessThanOrEqual(POLICY_DOCUMENT_MAX_REQUEST_BYTES + 2 * chunk.byteLength);
      expectNothingStoredOrQueued(mocks);
    });

    it("returns 400, not 500, for a body cut off before its declared Content-Length", async () => {
      const mocks = arrange();
      const formData = new FormData();
      formData.set("file", new File([SYNTHETIC_PDF], "policy.pdf", { type: "application/pdf" }));
      const { bytes, contentType } = await encodeMultipart(formData);
      const truncated = bytes.slice(0, bytes.byteLength - 40);

      const response = await POST(rawRequest(truncated, { "content-type": contentType, "content-length": String(bytes.byteLength) }), params);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "The upload could not be read. Please try again." });
      expectNothingStoredOrQueued(mocks);
    });

    it("returns 400, not 500, for a truncated multipart body without Content-Length", async () => {
      const mocks = arrange();
      const formData = new FormData();
      formData.set("file", new File([SYNTHETIC_PDF], "policy.pdf", { type: "application/pdf" }));
      const { bytes, contentType } = await encodeMultipart(formData);

      const response = await POST(rawRequest(bytes.slice(0, bytes.byteLength - 40), { "content-type": contentType }), params);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "The upload could not be read. Please try again." });
      expectNothingStoredOrQueued(mocks);
    });

    it("returns 400, not 500, for a body that is not multipart", async () => {
      const mocks = arrange();
      const response = await POST(rawRequest('{"file":"x"}', { "content-type": "application/json" }), params);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "The upload could not be read. Please try again." });
      expectNothingStoredOrQueued(mocks);
    });

    it("keeps the empty-file 400 and the no-file 400", async () => {
      const mocks = arrange();
      const empty = await POST(makeUploadRequest(new File([""], "empty.pdf", { type: "application/pdf" })), params);
      expect(empty.status).toBe(400);
      await expect(empty.json()).resolves.toEqual({ error: "Uploaded file is empty." });

      const formData = new FormData();
      formData.set("other", "value");
      const { bytes, contentType } = await encodeMultipart(formData);
      const noFile = await POST(rawRequest(bytes, { "content-type": contentType }), params);
      expect(noFile.status).toBe(400);
      await expect(noFile.json()).resolves.toEqual({ error: "No file uploaded." });
      expectNothingStoredOrQueued(mocks);
    });

    it("still checks authentication before reading an oversized body", async () => {
      const mocks = arrange();
      requireAuthenticatedRole.mockResolvedValue({ profile: null, response: safeErrorResponse(401, "Unauthorized.") });
      const response = await POST(makeUploadRequest(pdfOfSize(POLICY_DOCUMENT_MAX_BYTES + 1)), params);

      expect(response.status).toBe(401);
      expectNothingStoredOrQueued(mocks);
    });
  });

  describe("job lifecycle, buffer reuse, duplicates and failure handling (E2.3.2.4 S3)", () => {
    type ExtractInput = { policyDocumentId: string; storagePath: string; fileType: string; fileBytes?: Uint8Array };
    type UploadCall = [path: string, body: ArrayBuffer, options: { contentType: string; upsert: boolean }];

    /** Full control over Storage and the document insert, with every call recorded. */
    function arrangeS3(options: {
      uploadError?: unknown;
      insertError?: { message: string; code?: string } | null;
      insertThrows?: Error;
      removeResult?: { error: { message: string } | null };
      removeThrows?: Error;
      policyCompany?: string | null;
    } = {}) {
      const insert = jest.fn(async () => {
        if (options.insertThrows) throw options.insertThrows;
        return { error: options.insertError ?? null };
      }) as jest.MockedFunction<(row: Record<string, unknown>) => Promise<{ error: unknown }>>;
      const upload = jest.fn(async () => ({ data: options.uploadError ? null : { path: "x" }, error: options.uploadError ?? null })) as unknown as jest.MockedFunction<(...args: UploadCall) => Promise<{ error: unknown }>>;
      const remove = jest.fn(async () => {
        if (options.removeThrows) throw options.removeThrows;
        return options.removeResult ?? { error: null };
      }) as jest.MockedFunction<(paths: string[]) => Promise<{ error: unknown }>>;
      const bucket = { upload, remove };
      requireAuthenticatedRole.mockResolvedValue({ profile: adminProfile, response: null });
      supabaseAdmin.from.mockImplementation((table: string) => {
        if (table === "policies") {
          const company = options.policyCompany === undefined ? "company-a" : options.policyCompany;
          return makePolicyQuery(company === "company-a" ? { id: "policy-1", company_id: "company-a", title: "Policy A" } : null);
        }
        if (table === "policy_documents") return { insert };
        return { insert: jest.fn() };
      });
      supabaseAdmin.storage.from.mockReturnValue(bucket);
      extractAndPersistDocumentText.mockImplementation(async () => ({ text: "Extracted synthetic policy text that is long enough." }));
      createAiGenerationJob.mockImplementation(async () => ({ jobId: "job-s3" }));
      return { insert, upload, remove, bucket };
    }

    const extractInputs = () => (extractAndPersistDocumentText.mock.calls as unknown as Array<[ExtractInput]>).map(([input]) => input);
    const pdf = (body = SYNTHETIC_PDF, name = "policy.pdf") => new File([body], name, { type: "application/pdf" });

    it("exports a 60-second maxDuration for the upload route", async () => {
      const route = await import("./route");
      expect(route.maxDuration).toBe(60);
    });

    it("creates exactly one held job, without requesting generation, after a successful PDF extraction", async () => {
      arrangeS3();
      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toEqual({ success: true, documentId: expect.any(String), jobId: "job-s3", extractionStatus: "ready" });
      expect(createAiGenerationJob).toHaveBeenCalledTimes(1);
      expect(createAiGenerationJob).toHaveBeenCalledWith({
        companyId: "company-a",
        policyId: "policy-1",
        policyDocumentId: expect.any(String),
        createdBy: "admin-1",
        requestGeneration: false,
      });
    });

    it("extracts from the exact bytes that were validated and stored, so the object is not downloaded again (PDF)", async () => {
      const mocks = arrangeS3();
      await POST(makeUploadRequest(pdf()), params);

      const [input] = extractInputs();
      const [storedPath, storedBody] = mocks.upload.mock.calls[0];
      expect(input.storagePath).toBe(storedPath);
      expect(input.storagePath).toBe("company-a/policy-1/policy.pdf");
      expect(input.fileBytes).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(input.fileBytes as Uint8Array).equals(Buffer.from(storedBody))).toBe(true);
      expect(Buffer.from(input.fileBytes as Uint8Array).toString("latin1")).toBe(SYNTHETIC_PDF);
      // Only the one upload touched Storage: no download, no removal.
      expect(supabaseAdmin.storage.from).toHaveBeenCalledTimes(1);
      expect(mocks.bucket).not.toHaveProperty("download");
      expect(mocks.remove).not.toHaveBeenCalled();
    });

    it("extracts from the exact validated bytes for DOCX too, and keeps the stored object", async () => {
      const mocks = arrangeS3();
      const docx = await syntheticDocx();
      const response = await POST(makeUploadRequest(new File([docx], "procedure.docx", { type: DOCX_MIME })), params);

      expect(response.status).toBe(201);
      const [input] = extractInputs();
      expect(input.fileType).toBe(DOCX_MIME);
      expect(Buffer.from(input.fileBytes as Uint8Array).equals(Buffer.from(docx))).toBe(true);
      expect(mocks.upload).toHaveBeenCalledWith("company-a/policy-1/procedure.docx", expect.anything(), { contentType: DOCX_MIME, upsert: false });
      expect(mocks.remove).not.toHaveBeenCalled();
    });

    it("keeps concurrent uploads apart: each extraction gets only its own bytes, path and document", async () => {
      const mocks = arrangeS3();
      const bodies = [0, 1, 2, 3].map((i) => `%PDF-1.7\nconcurrent synthetic body ${i}\n%%EOF\n`);
      const responses = await Promise.all(bodies.map((body, i) => POST(makeUploadRequest(pdf(body, `policy-${i}.pdf`)), params)));

      expect(responses.map((response) => response.status)).toEqual([201, 201, 201, 201]);
      const rows = mocks.insert.mock.calls.map(([row]) => row);
      const inputs = extractInputs();
      expect(inputs).toHaveLength(4);
      for (const input of inputs) {
        const index = Number(/policy-(\d)\.pdf$/.exec(input.storagePath)?.[1]);
        expect(Buffer.from(input.fileBytes as Uint8Array).toString("latin1")).toBe(bodies[index]);
        const row = rows.find((candidate) => candidate.id === input.policyDocumentId);
        expect(row?.storage_path).toBe(input.storagePath);
      }
      expect(new Set(inputs.map((input) => input.policyDocumentId)).size).toBe(4);
      expect(createAiGenerationJob).toHaveBeenCalledTimes(4);
    });

    it("returns only the fixed failure code and audits it once, with ids from the verified profile", async () => {
      arrangeS3();
      const audit = jest.fn(async () => ({ error: null })) as unknown as jest.MockedFunction<(row: Record<string, unknown>) => Promise<{ error: unknown }>>;
      const base = supabaseAdmin.from.getMockImplementation()!;
      supabaseAdmin.from.mockImplementation((table: string) => (table === "audit_logs" ? { insert: audit } : base(table)));
      extractAndPersistDocumentText.mockImplementation(async () => {
        throw new DocumentExtractionError("secret parser detail", "no_text", true);
      });

      const response = await POST(makeUploadRequest(pdf()), params);
      const body = await response.json();

      expect(response.status).toBe(201);
      expect(body).toEqual({ success: true, documentId: expect.any(String), jobId: null, extractionStatus: "failed", failureCode: "no_text" });
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit.mock.calls[0][0]).toEqual({
        company_id: "company-a", user_id: adminProfile.id, action: "Document Extraction Failed", entity_type: "policy_document",
        entity_id: body.documentId, metadata: { policyId: "policy-1", failureCode: "no_text", trigger: "upload" },
      });
      expect(createAiGenerationJob).not.toHaveBeenCalled();
    });

    it.each([
      ["a parser failure", new Error("Invalid PDF structure.")],
      ["too little text", new Error("Extracted text is empty or too short to be useful.")],
      ["the page limit", new Error("The PDF has more than 500 pages.")],
      ["the text limit", new Error("The extracted text is longer than 1000000 characters.")],
      ["a failed 'ready' save (extraction persistence)", new Error('Failed to save policy document status "ready": connection reset')],
    ])("keeps the failed document and its object, and creates no job, after %s", async (_label, failure) => {
      const mocks = arrangeS3();
      extractAndPersistDocumentText.mockImplementation(async () => {
        throw failure;
      });

      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(201);
      const body = await response.json();
      expect(body).toEqual({ success: true, documentId: expect.any(String), jobId: null, extractionStatus: "failed" });
      expect(JSON.stringify(body)).not.toContain(failure.message);
      expect(createAiGenerationJob).not.toHaveBeenCalled();
      expect(mocks.insert).toHaveBeenCalledTimes(1);
      expect(mocks.remove).not.toHaveBeenCalled();
      expect(reportUnexpectedApiError).not.toHaveBeenCalled();
    });

    it("keeps the ready document and reports the problem accurately when job creation fails", async () => {
      const mocks = arrangeS3();
      createAiGenerationJob.mockImplementation(async () => {
        throw new Error("Failed to create AI generation job: connection reset");
      });

      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(201);
      const body = await response.json();
      expect(body).toMatchObject({ success: true, jobId: null, extractionStatus: "ready", jobStatus: "not_created" });
      expect(body.message).toMatch(/could not be prepared for AI generation/);
      expect(JSON.stringify(body)).not.toMatch(/connection reset/);
      expect(createAiGenerationJob).toHaveBeenCalledTimes(1);
      expect(mocks.remove).not.toHaveBeenCalled();
      expect(reportUnexpectedApiError).toHaveBeenCalledWith(expect.any(Error), "create_held_ai_job_after_upload");
    });

    it("creates no job and stores nothing for another company's policy", async () => {
      const mocks = arrangeS3({ policyCompany: null });
      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(404);
      expect(mocks.upload).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(createAiGenerationJob).not.toHaveBeenCalled();
    });

    it.each([
      ["HTTP 409", () => new StorageApiError("The resource already exists", 409, "409", "storage", "Duplicate")],
      ["HTTP 400 with statusCode 409 (older Storage API)", () => new StorageApiError("The resource already exists", 400, "409")],
    ])("returns 409 for a genuine duplicate object (%s), without a row, extraction, job or removal", async (_label, makeError) => {
      const mocks = arrangeS3({ uploadError: makeError() });
      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toEqual({ error: "A document with this file name has already been uploaded to this policy. Rename the file and upload it again." });
      expect(JSON.stringify(body)).not.toMatch(/resource already exists|Duplicate/);
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(mocks.remove).not.toHaveBeenCalled();
      expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
      expect(createAiGenerationJob).not.toHaveBeenCalled();
    });

    it.each([
      ["a 500", () => new StorageApiError("internal storage failure at bucket policy-documents", 500, "500")],
      ["a 403 policy refusal", () => new StorageApiError("new row violates row-level security policy", 403, "403")],
      ["a 413 from Storage", () => new StorageApiError("Payload too large", 413, "413")],
      ["a network error", () => new StorageUnknownError("fetch failed", new TypeError("fetch failed"))],
      ["an 'already exists' message without a 409", () => new StorageApiError("The resource already exists", 500, "500")],
    ])("keeps %s as a safe 500, without exposing the Storage error", async (_label, makeError) => {
      const mocks = arrangeS3({ uploadError: makeError() });
      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Document upload failed." });
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(mocks.remove).not.toHaveBeenCalled();
      expect(createAiGenerationJob).not.toHaveBeenCalled();
    });

    it("removes the newly uploaded object, and only that object, when the document insert fails", async () => {
      const mocks = arrangeS3({ insertError: { message: "insert failed", code: "23503" } });
      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Failed to create document record." });
      expect(mocks.remove).toHaveBeenCalledTimes(1);
      expect(mocks.remove).toHaveBeenCalledWith(["company-a/policy-1/policy.pdf"]);
      expect(extractAndPersistDocumentText).not.toHaveBeenCalled();
      expect(createAiGenerationJob).not.toHaveBeenCalled();
    });

    it.each([
      ["returns an error", { removeResult: { error: { message: "remove failed" } } }],
      ["throws", { removeThrows: new Error("remove threw") }],
    ])("still answers 500 and reports the leftover object (without its path) when cleanup %s", async (_label, cleanup) => {
      const mocks = arrangeS3({ insertError: { message: "insert failed" }, ...cleanup });
      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Failed to create document record." });
      expect(mocks.remove).toHaveBeenCalledTimes(1);
      expect(reportUnexpectedApiError).toHaveBeenCalledWith(expect.any(Error), "cleanup_policy_document_object");
      expect(JSON.stringify(reportUnexpectedApiError.mock.calls)).not.toContain("company-a/policy-1");
    });

    it("removes the new object when the insert throws unexpectedly, and answers with the generic 500", async () => {
      const mocks = arrangeS3({ insertThrows: new Error("socket hang up") });
      const response = await POST(makeUploadRequest(pdf()), params);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Document upload failed." });
      expect(mocks.remove).toHaveBeenCalledWith(["company-a/policy-1/policy.pdf"]);
      expect(reportUnexpectedApiError).toHaveBeenCalledWith(expect.any(Error), "upload_policy_document");
      expect(createAiGenerationJob).not.toHaveBeenCalled();
    });

    it("never removes anything when the upload itself was refused, so an existing object is never touched", async () => {
      const mocks = arrangeS3({ uploadError: new StorageApiError("The resource already exists", 409, "409") });
      await POST(makeUploadRequest(pdf()), params);
      expect(mocks.remove).not.toHaveBeenCalled();
    });
  });
});
