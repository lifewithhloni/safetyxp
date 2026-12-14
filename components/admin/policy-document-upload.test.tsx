import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, jest } from "@jest/globals";
import {
  isDuplicateFileName,
  POLICY_DOCUMENT_MAX_BYTES,
  POLICY_DOCUMENT_MIME_TYPES,
  PolicyDocumentUploadView,
  policyDocumentUploadUrl,
  policyLoginLocation,
  resolveUploadOutcome,
  storageFileName,
  UPLOAD_MESSAGES,
  uploadPolicyDocument,
  validatePolicyDocumentFile,
  type UploadViewState,
} from "./policy-document-upload";
import { POLICY_DOCUMENT_UPLOAD_ERRORS } from "@/lib/uploads/policy-document-upload-limits";
import { DOCUMENT_EXTRACTION_FAILURE_MESSAGES } from "@/lib/uploads/document-extraction-failure";

const POLICY_ID = "11111111-1111-4111-8111-111111111111";
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const fileOf = (name: string, type: string, size = 16) => new File([new Uint8Array(size)], name, { type });
/** A File whose reported size is `size` without allocating it. */
const sizedFile = (name: string, type: string, size: number) => {
  const file = fileOf(name, type, 1);
  Object.defineProperty(file, "size", { value: size });
  return file;
};

function deps(fetcher: typeof fetch, file: File = fileOf("handbook.pdf", PDF)) {
  return { fetcher, policyId: POLICY_ID, file, uploadingRef: { current: false }, onUploadingChange: jest.fn<(uploading: boolean) => void>() };
}

const respond = (status: number, body?: unknown) =>
  jest.fn<typeof fetch>().mockResolvedValue(body === undefined ? new Response(null, { status }) : Response.json(body, { status }));

describe("validatePolicyDocumentFile", () => {
  it("accepts PDF and DOCX within the limit", () => {
    expect(validatePolicyDocumentFile(fileOf("a.pdf", PDF))).toBeNull();
    expect(validatePolicyDocumentFile(fileOf("a.docx", DOCX))).toBeNull();
    expect(validatePolicyDocumentFile(sizedFile("max.pdf", PDF, POLICY_DOCUMENT_MAX_BYTES))).toBeNull();
  });

  it("uses exactly the MIME types and size limit of the server", () => {
    expect([...POLICY_DOCUMENT_MIME_TYPES]).toEqual([PDF, DOCX]);
    expect(POLICY_DOCUMENT_MAX_BYTES).toBe(4 * 1024 * 1024);
  });

  it("requires a file", () => {
    expect(validatePolicyDocumentFile(null)).toBe(UPLOAD_MESSAGES.missing);
    expect(validatePolicyDocumentFile(undefined)).toBe(UPLOAD_MESSAGES.missing);
  });

  it("rejects an empty file", () => {
    expect(validatePolicyDocumentFile(fileOf("empty.pdf", PDF, 0))).toBe(UPLOAD_MESSAGES.empty);
  });

  it.each([
    ["PPTX", "slides.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["legacy DOC", "old.doc", "application/msword"],
    ["plain text", "notes.txt", "text/plain"],
    ["an image", "scan.png", "image/png"],
    ["no type", "mystery", ""],
    ["a PDF name with the wrong type", "fake.pdf", "text/html"],
  ])("rejects %s", (_label, name, type) => {
    expect(validatePolicyDocumentFile(fileOf(name, type))).toBe(UPLOAD_MESSAGES.unsupported);
  });

  it("rejects files larger than 4 MiB", () => {
    expect(validatePolicyDocumentFile(sizedFile("big.pdf", PDF, POLICY_DOCUMENT_MAX_BYTES + 1))).toBe(UPLOAD_MESSAGES.tooLarge);
    expect(UPLOAD_MESSAGES.tooLarge).toBe("The file is larger than the 4 MB limit.");
  });

  it("rejects a file name that would collide with an existing document", () => {
    expect(validatePolicyDocumentFile(fileOf("handbook.pdf", PDF), ["handbook.pdf"])).toBe(UPLOAD_MESSAGES.duplicate);
  });
});

describe("duplicate file names", () => {
  it("applies the upload route's storage-name rule", () => {
    expect(storageFileName("Fire Safety (v2).pdf")).toBe("Fire_Safety_v2_.pdf");
    expect(storageFileName("a  b.pdf")).toBe("a_b.pdf");
    expect(storageFileName(`${"x".repeat(250)}.pdf`)).toHaveLength(200);
  });

  it("detects names that differ only in characters the route replaces", () => {
    expect(isDuplicateFileName("Fire Safety.pdf", ["Fire_Safety.pdf"])).toBe(true);
    expect(isDuplicateFileName("Fire Safety!.pdf", ["Fire Safety?.pdf"])).toBe(true);
    expect(isDuplicateFileName("handbook.pdf", ["handbook-v2.pdf", "other.docx"])).toBe(false);
    expect(isDuplicateFileName("handbook.pdf", [])).toBe(false);
  });

  it("is case-sensitive, like storage paths", () => {
    expect(isDuplicateFileName("Handbook.pdf", ["handbook.pdf"])).toBe(false);
  });
});

describe("uploadPolicyDocument", () => {
  it("posts multipart form data with the file under 'file' to the encoded policy URL", async () => {
    const fetcher = respond(201, { success: true, documentId: "doc-1", jobId: "job-1", extractionStatus: "ready" });
    const file = fileOf("handbook.pdf", PDF);

    await uploadPolicyDocument(deps(fetcher, file));

    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/policies/${POLICY_ID}/documents/upload`);
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("file")).toBe(file);
    expect([...(init.body as FormData).keys()]).toEqual(["file"]);
  });

  it("leaves the multipart Content-Type to the browser", async () => {
    const fetcher = respond(201, { documentId: "doc-1", extractionStatus: "ready" });
    await uploadPolicyDocument(deps(fetcher));

    const init = fetcher.mock.calls[0][1] as RequestInit;
    expect(init.headers).toBeUndefined();
  });

  it("encodes the policy id in the URL", () => {
    expect(policyDocumentUploadUrl("a/b?c")).toBe("/api/policies/a%2Fb%3Fc/documents/upload");
  });

  it("reports a successful upload with text extracted", async () => {
    const input = deps(respond(201, { success: true, documentId: "doc-1", jobId: "job-1", extractionStatus: "ready" }));

    await expect(uploadPolicyDocument(input)).resolves.toEqual({ kind: "uploaded", documentId: "doc-1", extractionStatus: "ready" });
    expect(input.onUploadingChange.mock.calls).toEqual([[true], [false]]);
    expect(input.uploadingRef.current).toBe(false);
  });

  it("reports a successful upload whose extraction failed", async () => {
    await expect(uploadPolicyDocument(deps(respond(201, { success: true, documentId: "doc-1", jobId: "job-1", extractionStatus: "failed" }))))
      .resolves.toEqual({ kind: "uploaded", documentId: "doc-1", extractionStatus: "failed" });
  });

  it("keeps a known failure code and drops an unknown one", async () => {
    const failed = (failureCode: string) => uploadPolicyDocument(deps(respond(201, { success: true, documentId: "doc-1", jobId: null, extractionStatus: "failed", failureCode })));
    const known = await failed("no_text");
    expect(known).toEqual({ kind: "uploaded", documentId: "doc-1", extractionStatus: "failed", failureCode: "no_text" });
    expect(resolveUploadOutcome(known, "scan.pdf", { status: "uploading", fileName: "scan.pdf" }).state).toMatchObject({ failureCode: "no_text" });
    await expect(failed("<b>x</b>")).resolves.toEqual({ kind: "uploaded", documentId: "doc-1", extractionStatus: "failed" });
  });

  it("treats an incomplete success response as an error", async () => {
    await expect(uploadPolicyDocument(deps(respond(201, { documentId: "doc-1" })))).resolves.toEqual({ kind: "error", message: UPLOAD_MESSAGES.incomplete });
    await expect(uploadPolicyDocument(deps(respond(201, { documentId: "doc-1", extractionStatus: "maybe" })))).resolves.toEqual({ kind: "error", message: UPLOAD_MESSAGES.incomplete });
  });

  it("shows the route's fixed 400 message, or a fallback", async () => {
    await expect(uploadPolicyDocument(deps(respond(400, { error: "Uploaded file is empty." })))).resolves.toEqual({ kind: "error", message: "Uploaded file is empty." });
    await expect(uploadPolicyDocument(deps(respond(400)))).resolves.toEqual({ kind: "error", message: UPLOAD_MESSAGES.invalid });
  });

  it.each([
    [403, UPLOAD_MESSAGES.forbidden],
    [404, UPLOAD_MESSAGES.notFound],
    [413, UPLOAD_MESSAGES.tooLarge],
    [415, UPLOAD_MESSAGES.unsupported],
    [429, UPLOAD_MESSAGES.rateLimited],
    [500, UPLOAD_MESSAGES.failed],
    [503, UPLOAD_MESSAGES.failed],
  ])("maps %i to a safe message and never shows the server body", async (status, message) => {
    const outcome = await uploadPolicyDocument(deps(respond(status, { error: 'storage error: bucket "policy-documents" path company-a/x' })));

    expect(outcome).toEqual({ kind: "error", message });
    expect(JSON.stringify(outcome)).not.toMatch(/bucket|company-a/);
  });

  it("shows the duplicate-file message for the route's 409, never the server body", async () => {
    const outcome = await uploadPolicyDocument(deps(respond(409, { error: 'storage: "The resource already exists" company-a/x' })));
    expect(outcome).toEqual({ kind: "error", message: UPLOAD_MESSAGES.duplicate });
    expect(UPLOAD_MESSAGES.duplicate).toBe(POLICY_DOCUMENT_UPLOAD_ERRORS.duplicate);
  });

  it("treats a ready upload whose held job could not be created as uploaded", async () => {
    await expect(uploadPolicyDocument(deps(respond(201, {
      success: true, documentId: "doc-1", jobId: null, extractionStatus: "ready", jobStatus: "not_created", message: POLICY_DOCUMENT_UPLOAD_ERRORS.jobNotCreated,
    })))).resolves.toEqual({ kind: "uploaded", documentId: "doc-1", extractionStatus: "ready" });
  });

  it("shows the route's own 413 size message", async () => {
    await expect(uploadPolicyDocument(deps(respond(413, { error: POLICY_DOCUMENT_UPLOAD_ERRORS.tooLarge }))))
      .resolves.toEqual({ kind: "error", message: "The file is larger than the 4 MB limit." });
  });

  it("falls back to the local size message for a 413 that is not the route's (e.g. a platform page)", async () => {
    await expect(uploadPolicyDocument(deps(jest.fn<typeof fetch>().mockResolvedValue(new Response("Request Entity Too Large", { status: 413 })))))
      .resolves.toEqual({ kind: "error", message: UPLOAD_MESSAGES.tooLarge });
  });

  it.each([
    POLICY_DOCUMENT_UPLOAD_ERRORS.unsupportedType,
    POLICY_DOCUMENT_UPLOAD_ERRORS.extensionMismatch,
    POLICY_DOCUMENT_UPLOAD_ERRORS.invalidDocument,
  ])("shows the route's own 415 signature-validation message: %s", async (message) => {
    await expect(uploadPolicyDocument(deps(respond(415, { error: message })))).resolves.toEqual({ kind: "error", message });
  });

  it("never shows an unrecognised 413 or 415 body, such as an internal exception", async () => {
    for (const status of [413, 415]) {
      const outcome = await uploadPolicyDocument(deps(respond(status, { error: "TypeError: Cannot read properties of undefined at parseMultipart (route.ts:42)" })));
      expect(JSON.stringify(outcome)).not.toMatch(/TypeError|route\.ts|parseMultipart/);
    }
  });

  it("sends a signed-out admin to login and back to this policy", async () => {
    await expect(uploadPolicyDocument(deps(respond(401, { error: "Unauthorized." })))).resolves.toEqual({ kind: "login", location: policyLoginLocation(POLICY_ID) });
    expect(policyLoginLocation(POLICY_ID)).toBe(`/login?redirect=%2Fadmin%2Fpolicies%2F${POLICY_ID}`);
  });

  it("reports a network failure and releases the guard", async () => {
    const input = deps(jest.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(uploadPolicyDocument(input)).resolves.toEqual({ kind: "error", message: UPLOAD_MESSAGES.network });
    expect(input.uploadingRef.current).toBe(false);
  });

  it("refuses a second upload while one is in progress", async () => {
    let release: (response: Response) => void = () => undefined;
    const fetcher = jest.fn<typeof fetch>().mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const input = deps(fetcher);

    const first = uploadPolicyDocument(input);
    await expect(uploadPolicyDocument(input)).resolves.toEqual({ kind: "busy" });
    expect(fetcher).toHaveBeenCalledTimes(1);

    release(Response.json({ documentId: "doc-1", extractionStatus: "ready" }, { status: 201 }));
    await expect(first).resolves.toMatchObject({ kind: "uploaded" });
    expect(input.uploadingRef.current).toBe(false);
  });

  it("never calls the AI generation endpoint", async () => {
    const fetcher = respond(201, { documentId: "doc-1", jobId: "job-1", extractionStatus: "ready" });
    await uploadPolicyDocument(deps(fetcher));

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.map(([url]) => String(url))).not.toContain("/api/ai/generate");
  });
});

describe("resolveUploadOutcome", () => {
  const uploading: UploadViewState = { status: "uploading", fileName: "handbook.pdf" };

  it("refreshes the server-rendered page after a successful upload", () => {
    expect(resolveUploadOutcome({ kind: "uploaded", documentId: "d", extractionStatus: "ready" }, "handbook.pdf", uploading)).toEqual({
      state: { status: "uploaded", fileName: "handbook.pdf", extractionStatus: "ready" }, refresh: true, navigateTo: null,
    });
    expect(resolveUploadOutcome({ kind: "uploaded", documentId: "d", extractionStatus: "failed" }, "handbook.pdf", uploading).refresh).toBe(true);
  });

  it("does not refresh after an error, and shows the message for a retry", () => {
    expect(resolveUploadOutcome({ kind: "error", message: UPLOAD_MESSAGES.failed }, "handbook.pdf", uploading)).toEqual({
      state: { status: "error", message: UPLOAD_MESSAGES.failed }, refresh: false, navigateTo: null,
    });
  });

  it("navigates to login without refreshing", () => {
    expect(resolveUploadOutcome({ kind: "login", location: "/login?x" }, "handbook.pdf", uploading)).toMatchObject({ refresh: false, navigateTo: "/login?x" });
  });
});

describe("PolicyDocumentUploadView", () => {
  const render = (state: UploadViewState, extra: { selectedFileName?: string | null; warning?: string | null } = {}) =>
    renderToStaticMarkup(createElement(PolicyDocumentUploadView, {
      state,
      selectedFileName: extra.selectedFileName ?? null,
      warning: extra.warning ?? null,
      onFileChange: () => undefined,
      onSubmit: () => undefined,
    }));

  it("idle: shows the file control, accepted formats and limit", () => {
    const markup = render({ status: "idle" });

    expect(markup).toContain('type="file"');
    expect(markup).toContain('name="file"');
    expect(markup).toContain(`accept=".pdf,.docx,${PDF},${DOCX}"`);
    expect(markup).toContain("PDF or DOCX · up to 4 MB");
    expect(markup).toContain("Choose a file");
    expect(markup).toMatch(/<button type="submit" disabled=""/);
  });

  it("uploading: shows an indeterminate status, no percentage, and disables the controls", () => {
    const markup = render({ status: "uploading", fileName: "handbook.pdf" }, { selectedFileName: "handbook.pdf" });

    expect(markup).toContain("Uploading and extracting text…");
    expect(markup).toContain('role="status"');
    expect(markup).toContain("animate-spin");
    expect(markup).not.toMatch(/\d+\s*%|<progress|aria-valuenow/);
    expect(markup.match(/disabled=""/g)).toHaveLength(2);
  });

  it("success with extraction complete", () => {
    const markup = render({ status: "uploaded", fileName: "handbook.pdf", extractionStatus: "ready" });

    expect(markup).toContain("handbook.pdf");
    expect(markup).toContain("Text extraction complete");
  });

  it("success with extraction failed makes clear the document was still uploaded", () => {
    const markup = render({ status: "uploaded", fileName: "scan.pdf", extractionStatus: "failed" });

    expect(markup).toContain("was uploaded, but text extraction failed");
    expect(markup).toContain("The document is");
    expect(markup).not.toContain("Text extraction complete");
  });

  it("success with a known extraction failure explains what to do", () => {
    const markup = render({ status: "uploaded", fileName: "scan.pdf", extractionStatus: "failed", failureCode: "no_text" });
    expect(markup).toContain(DOCUMENT_EXTRACTION_FAILURE_MESSAGES.no_text.replace("'", "&#x27;"));
  });

  it("error: shows the message as an alert and keeps the control usable for a retry", () => {
    const markup = render({ status: "error", message: UPLOAD_MESSAGES.rateLimited }, { selectedFileName: "handbook.pdf" });

    expect(markup).toContain('role="alert"');
    expect(markup).toContain(UPLOAD_MESSAGES.rateLimited);
    expect(markup).not.toMatch(/<input[^>]*disabled/);
    expect(markup).not.toMatch(/<button type="submit" disabled=""/);
  });

  it("warns about a duplicate file name and blocks that upload", () => {
    const markup = render({ status: "idle" }, { selectedFileName: "handbook.pdf", warning: UPLOAD_MESSAGES.duplicate });

    expect(markup).toContain("Rename the file and upload it again");
    expect(markup).toMatch(/<button type="submit" disabled=""/);
  });

  it("offers no generation controls", () => {
    const markup = render({ status: "uploaded", fileName: "handbook.pdf", extractionStatus: "ready" });

    expect(markup).not.toMatch(/generate|AI content|job/i);
  });
});
