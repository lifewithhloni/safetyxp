/**
 * The single source of truth for policy-document upload size limits and the fixed, safe messages
 * the upload route returns for refused files. The upload route enforces these limits on the server;
 * the upload panel uses the same values only to warn the user early. This module holds plain
 * constants only, so it is safe to import from both server and client code.
 */

/** Maximum size of the uploaded file itself: exactly 4 MiB (4 × 1024 × 1024 bytes). */
export const POLICY_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;

/** Human-readable form of POLICY_DOCUMENT_MAX_BYTES for messages and labels. */
export const POLICY_DOCUMENT_MAX_SIZE_LABEL = "4 MB";

/**
 * Allowance for the multipart/form-data framing around the one "file" part: the boundary lines,
 * the Content-Disposition header (including the file name) and the Content-Type header. In
 * practice this is well under 1 KiB, even for a long non-ASCII file name; 64 KiB is a generous
 * ceiling.
 */
export const POLICY_DOCUMENT_MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/**
 * Largest complete request body the upload route will read. The route reads no more than this, so
 * a larger body is refused with 413 and is never parsed.
 */
export const POLICY_DOCUMENT_MAX_REQUEST_BYTES = POLICY_DOCUMENT_MAX_BYTES + POLICY_DOCUMENT_MULTIPART_OVERHEAD_BYTES;

/**
 * Vercel Functions refuse request bodies over 4.5 MB before the function runs. This uses the
 * stricter decimal reading (4,500,000 bytes, not 4.5 MiB), so the request limit above stays under
 * the platform limit under either reading.
 */
export const PLATFORM_REQUEST_BODY_LIMIT_BYTES = 4_500_000;

/** Fixed messages returned by the upload route. None of them includes request or file details. */
export const POLICY_DOCUMENT_UPLOAD_ERRORS = {
  noFile: "No file uploaded.",
  empty: "Uploaded file is empty.",
  unreadable: "The upload could not be read. Please try again.",
  tooLarge: `The file is larger than the ${POLICY_DOCUMENT_MAX_SIZE_LABEL} limit.`,
  unsupportedType: "Unsupported file type. Only PDF and DOCX are accepted.",
  extensionMismatch: "The file extension does not match the file content. Use .pdf for PDF files and .docx for Word documents.",
  invalidDocument: "The file is not a valid PDF or DOCX document.",
  duplicate: "A document with this file name has already been uploaded to this policy. Rename the file and upload it again.",
  jobNotCreated: "The document was uploaded and its text extracted, but it could not be prepared for AI generation. You can still request AI generation for it.",
} as const;
