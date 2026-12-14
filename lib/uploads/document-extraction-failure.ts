/**
 * Why a policy document's text extraction failed, as fixed codes. The codes and messages never contain
 * file content, file names, storage paths or parser output. Plain constants and an error class only, so
 * this module is safe to import from both server and client code.
 */
export const DOCUMENT_EXTRACTION_FAILURE_CODES = [
  "no_text",
  "unreadable",
  "too_many_pages",
  "text_too_long",
  "unsupported_type",
  "stored_file_invalid",
  "storage_unavailable",
  "processing_error",
] as const;

export type DocumentExtractionFailureCode = (typeof DOCUMENT_EXTRACTION_FAILURE_CODES)[number];

/** What an administrator can do about each failure. */
export const DOCUMENT_EXTRACTION_FAILURE_MESSAGES: Readonly<Record<DocumentExtractionFailureCode, string>> = Object.freeze({
  no_text: "Not enough readable text was found. If this is a scan, upload a version with selectable text.",
  unreadable: "The file may be damaged or password-protected. Save a new copy and upload it under a new name.",
  too_many_pages: "The PDF has more than 500 pages. Split it into smaller documents.",
  text_too_long: "The document has more than 1,000,000 characters of text. Split it into smaller documents.",
  unsupported_type: "Only PDF and DOCX documents can be read.",
  stored_file_invalid: "The saved file did not pass its checks. Upload the document again under a new name.",
  storage_unavailable: "The saved file could not be opened. Please try again later.",
  processing_error: "Something went wrong while processing the document. Please try again later.",
});

export function isDocumentExtractionFailureCode(value: unknown): value is DocumentExtractionFailureCode {
  return typeof value === "string" && (DOCUMENT_EXTRACTION_FAILURE_CODES as readonly string[]).includes(value);
}

/** Thrown by extractAndPersistDocumentText for every failure. `message` is for server logs only. */
export class DocumentExtractionError extends Error {
  constructor(
    message: string,
    readonly code: DocumentExtractionFailureCode,
    /** True only when the document row was saved as "failed" for this attempt. */
    readonly markedFailed: boolean,
  ) {
    super(message);
    this.name = "DocumentExtractionError";
  }
}
