import type { PolicyDocumentMetadata, PolicyAnalysis } from "@/types/ai-content";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { countVerifiedPdfPages, PdfPageTreeError } from "@/services/ai/pdf-page-tree.service";
import {
  buildDocxCanonicalText,
  buildExtractionResult,
  buildPdfCanonicalText,
  CanonicalTextError,
  type DocumentExtractionResult,
  type MammothNode,
} from "@/services/ai/document-extraction-v2";
import type { BlockHint, PageSpanHint } from "@/services/ai/document-structure.service";
import {
  persistDocumentStructure,
  prepareExtractionMetadata,
  removeStaleDocumentStructure,
  type PolicyDocumentExtractionMetadata,
  type StructurePersistenceResult,
} from "@/services/ai/document-structure-persistence.service";
import { readValidatedStoredPolicyDocument } from "@/services/ai/stored-policy-document.service";
import { DocumentExtractionError, type DocumentExtractionFailureCode } from "@/lib/uploads/document-extraction-failure";

type UploadLikeFile = { name: string; type: string; content: string };

const SUPPORTED_MIME_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);


type PdfWorkerLoader = () => Promise<unknown>;

/**
 * Returns a function that runs `load` once and shares its promise between concurrent callers.
 * A rejected load is not kept, so the next call tries again instead of failing forever.
 */
export function createPdfWorkerRegistration(load: PdfWorkerLoader): () => Promise<void> {
  let registration: Promise<void> | null = null;

  return function ensurePdfWorkerRegistered() {
    if (!registration) {
      registration = load().then(
        () => undefined,
        (error: unknown) => {
          registration = null;
          throw error;
        },
      );
    }
    return registration;
  };
}

/**
 * In Node, pdf.js runs its worker on the main thread. If globalThis.pdfjsWorker is not set, it
 * imports GlobalWorkerOptions.workerSrc ("./pdf.worker.mjs") relative to the running file, which
 * inside a Turbopack server chunk points to a file that does not exist; the failure then sticks for
 * the whole process. Loading the worker module first sets globalThis.pdfjsWorker, so pdf.js never
 * needs that path. The import is a static, local module path: no CDN or network access is involved.
 */
async function loadPdfJsWorker() {
  await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const registered = (globalThis as { pdfjsWorker?: { WorkerMessageHandler?: unknown } }).pdfjsWorker;
  if (!registered?.WorkerMessageHandler) {
    throw new Error("The PDF.js worker module loaded but did not register its message handler.");
  }
}

const ensurePdfWorkerRegistered = createPdfWorkerRegistration(loadPdfJsWorker);

/** Largest PDF, in pages, whose text is extracted. Larger documents fail; they are never truncated. */
export const MAX_PDF_PAGES = 500;

/**
 * Largest extracted text, after normalization, that may be saved as a "ready" document. Measured in
 * UTF-16 code units (String.length), which is never less than the number of characters, so the
 * stored text can never exceed 1,000,000 characters. Longer text fails; it is never truncated.
 */
export const MAX_EXTRACTED_TEXT_LENGTH = 1_000_000;

/** Fixed, content-free reasons for refusing a document that parsed but breaks a limit. */
export const DOCUMENT_EXTRACTION_LIMIT_MESSAGES = {
  pageCountUnknown: "The PDF page count could not be determined.",
  pageTreeUnverifiable: "The PDF page tree could not be verified.",
  tooManyPages: `The PDF has more than ${MAX_PDF_PAGES} pages.`,
  textTooLong: `The extracted text is longer than ${MAX_EXTRACTED_TEXT_LENGTH} characters.`,
} as const;

/** The page count must be a positive whole number no larger than the limit; anything else fails closed. */
function assertPdfPageCount(total: unknown) {
  if (typeof total !== "number" || !Number.isInteger(total) || total < 1) {
    throw new Error(DOCUMENT_EXTRACTION_LIMIT_MESSAGES.pageCountUnknown);
  }
  if (total > MAX_PDF_PAGES) {
    throw new Error(DOCUMENT_EXTRACTION_LIMIT_MESSAGES.tooManyPages);
  }
}

/**
 * The actual page count from an independent walk of the page tree. pdf.js trusts the declared
 * /Count (or linearization /N), so a tree that declares fewer pages than it holds would otherwise
 * be extracted partially without any error. More than MAX_PDF_PAGES pages, or a tree that cannot be
 * verified completely, fails before pdf.js is loaded.
 */
function verifiedPdfPageCount(buffer: Buffer): number {
  try {
    return countVerifiedPdfPages(buffer, MAX_PDF_PAGES);
  } catch (error) {
    if (error instanceof PdfPageTreeError) {
      throw new Error(error.reason === "too_many_pages" ? DOCUMENT_EXTRACTION_LIMIT_MESSAGES.tooManyPages : DOCUMENT_EXTRACTION_LIMIT_MESSAGES.pageTreeUnverifiable);
    }
    throw new Error(DOCUMENT_EXTRACTION_LIMIT_MESSAGES.pageTreeUnverifiable);
  }
}

/** pdf.js must see exactly the verified pages; otherwise its text would not be the whole document. */
function assertMatchesVerifiedCount(reported: number, verified: number) {
  if (reported !== verified) throw new Error(DOCUMENT_EXTRACTION_LIMIT_MESSAGES.pageTreeUnverifiable);
}

/** Where an extraction attempt currently is; used only to classify a failure. */
type ExtractionProgress = { stage: "read" | "parse" | "load_parser" | "save" };

const TEXT_TOO_SHORT_MESSAGE = "Extracted text is empty or too short to be useful.";
const UNSUPPORTED_TYPE_PREFIX = "Unsupported file type: ";

/**
 * The fixed failure code for an extraction error. A failure to load the parser itself is ours, not the
 * document's. Stored-file errors are recognised by their fixed name and code.
 */
function classifyExtractionFailure(error: unknown, stage: ExtractionProgress["stage"]): DocumentExtractionFailureCode {
  const { name, code, message } = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; code?: unknown; message?: unknown };
  if (name === "StoredPolicyDocumentError") {
    return code === "stored_download_failed" || code === "stored_document_not_found" ? "storage_unavailable" : "stored_file_invalid";
  }
  if (message === DOCUMENT_EXTRACTION_LIMIT_MESSAGES.tooManyPages) return "too_many_pages";
  if (message === DOCUMENT_EXTRACTION_LIMIT_MESSAGES.textTooLong) return "text_too_long";
  if (message === TEXT_TOO_SHORT_MESSAGE) return "no_text";
  if (typeof message === "string" && message.startsWith(UNSUPPORTED_TYPE_PREFIX)) return "unsupported_type";
  if (stage === "read") return "storage_unavailable";
  return stage === "parse" ? "unreadable" : "processing_error";
}

async function extractPdf(buffer: Buffer, progress: ExtractionProgress): Promise<{ text: string; pageSpans: PageSpanHint[]; pageCount: number }> {
  const verifiedPages = verifiedPdfPageCount(buffer);

  // The worker must be registered before pdf-parse (and pdf.js) are loaded or any parser is created.
  progress.stage = "load_parser";
  await ensurePdfWorkerRegistered();

  // pdf-parse v2 uses a class-based API: new PDFParse(options).getText()
  const { PDFParse } = await import("pdf-parse");
  progress.stage = "parse";
  const parser = new PDFParse({ data: buffer });

  try {
    // The page count pdf.js will extract (numPages) is checked before any page text is extracted.
    // getInfo() loads the document once; getText() reuses it.
    const info = await parser.getInfo();
    assertPdfPageCount(info.total);
    assertMatchesVerifiedCount(info.total, verifiedPages);

    const result = await parser.getText();
    // getText() walks the same loaded document: it must report, and return text for, every page.
    if (result.total !== undefined) {
      assertPdfPageCount(result.total);
      assertMatchesVerifiedCount(result.total, verifiedPages);
    }
    // Version 2 builds the canonical text from the page objects themselves, so they are required.
    if (!Array.isArray(result.pages)) throw new Error(DOCUMENT_EXTRACTION_LIMIT_MESSAGES.pageTreeUnverifiable);
    assertMatchesVerifiedCount(result.pages.length, verifiedPages);
    try {
      // Every verified page, empty ones included, with its exact span; no "-- n of N --" markers.
      const { text, pageSpans } = buildPdfCanonicalText(result.pages, verifiedPages);
      return { text, pageSpans, pageCount: verifiedPages };
    } catch (error) {
      if (error instanceof CanonicalTextError) throw new Error(DOCUMENT_EXTRACTION_LIMIT_MESSAGES.pageTreeUnverifiable);
      throw error;
    }
  } finally {
    // Frees pdf.js resources after success and failure alike. A cleanup failure is reported but never
    // replaces the extraction result or the original extraction error.
    await parser.destroy().catch((cleanupError: unknown) => {
      reportServerError(cleanupError, {
        component: "document_processing",
        operation: "destroy_pdf_parser",
        failure_scope: "extraction",
        file_type: "pdf",
      });
    });
  }
}

/** Development-only: the error class and a shortened, URL-free message. Never document content. */
function logExtractionFailureInDevelopment(error: unknown, fileType: string) {
  if (process.env.NODE_ENV !== "development") return;
  const errorClass = error instanceof Error ? error.constructor.name : typeof error;
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/\S+/g, "<url>")
    .slice(0, 300);
  console.error(`[document-extraction] ${fileType} extraction failed: ${errorClass}: ${message}`);
}

/**
 * Version 2 DOCX extraction from mammoth's document model (its supported transformDocument hook).
 * The hook captures the model and hands back an empty document, so mammoth generates no HTML and
 * reads no image (verified in document-extraction-v2.test.ts); the image converter never reads image
 * bytes either. External file access stays disabled. Nothing HTML is produced, stored or rendered.
 */
async function extractDocx(buffer: Buffer, progress: ExtractionProgress): Promise<{ text: string; blocks: BlockHint[] }> {
  progress.stage = "load_parser";
  const mammoth = await import("mammoth");
  progress.stage = "parse";
  let documentModel: MammothNode | null = null;
  await mammoth.convertToHtml(
    { buffer },
    {
      externalFileAccess: false,
      convertImage: mammoth.images.imgElement(async () => ({ src: "" })),
      transformDocument: (document: MammothNode) => {
        documentModel = document;
        return { ...document, children: [] };
      },
    },
  );
  if (!documentModel) throw new Error("The DOCX document model could not be read.");
  return buildDocxCanonicalText(documentModel);
}

// Matches the readiness check in /api/ai/generate and the AI job worker, so a document
// marked "ready" can always be used for generation.
export const MIN_EXTRACTED_TEXT_LENGTH = 50;

type PolicyDocumentStatusUpdate =
  | { processing_status: "extracting" }
  // Version 2: the text and its extraction metadata in one UPDATE (migration 030's hash trigger
  // checks text_sha256 against the text written by the same statement).
  | (PolicyDocumentExtractionMetadata & { processing_status: "ready" })
  | { processing_status: "failed" };

/**
 * A claimed retry attempt (migration 031): the processing_started_at that
 * claim_policy_document_extraction set. Writes for the attempt only apply while the document is
 * still "extracting" under exactly this timestamp, so a late write from a superseded attempt
 * changes nothing.
 */
export type ExtractionAttempt = { processingStartedAt: string };

// Supabase returns database errors in the result instead of throwing, so every update is
// checked, and must have changed exactly the one document row.
async function updatePolicyDocument(policyDocumentId: string, values: PolicyDocumentStatusUpdate, attempt?: ExtractionAttempt) {
  const status = values.processing_status;
  let query = supabaseAdmin
    .from("policy_documents")
    .update(values)
    .eq("id", policyDocumentId);
  if (attempt) {
    query = query.eq("processing_status", "extracting").eq("processing_started_at", attempt.processingStartedAt);
  }
  const { data, error } = await query.select("id");

  if (error) {
    throw new Error(`Failed to save policy document status "${status}": ${error.message}`);
  }

  const updatedRows = Array.isArray(data) ? data.length : 0;
  if (updatedRows !== 1) {
    throw new Error(`Saving policy document status "${status}" updated ${updatedRows} rows instead of 1.`);
  }
}

/**
 * Extracts a policy document's text and persists it to policy_documents.extracted_text. Resolves
 * only after the text and the "ready" status are saved; any failure rejects with a
 * DocumentExtractionError (the original message plus a fixed, content-free code) after marking the
 * document "failed".
 *
 * `fileBytes`, when given, are the exact bytes the caller already validated and stored at
 * `storagePath`; they are read (never modified or kept) instead of downloading the object again.
 * Without them the document is downloaded from Storage once and validated first (R2: canonical path,
 * 4 MiB limit, recorded size and type, and the upload signature checks); an invalid stored file fails
 * the extraction before any parsing.
 *
 * Limits: a PDF may have at most MAX_PDF_PAGES pages, and the normalized text of any document at
 * most MAX_EXTRACTED_TEXT_LENGTH characters. A document over either limit fails; nothing is truncated.
 */
export async function extractAndPersistDocumentText(input: {
  policyDocumentId: string;
  storagePath: string;
  fileType: string;
  fileBytes?: Uint8Array;
  /**
   * A retry already claimed with claim_policy_document_extraction (the row is "extracting"). The
   * initial "extracting" update is then skipped, and the "ready"/"failed" updates apply only to
   * this attempt. Omitted by the upload route: behaviour unchanged.
   */
  attempt?: ExtractionAttempt;
}): Promise<{ text: string; extraction: DocumentExtractionResult; structurePersistence: StructurePersistenceResult }> {
  const fileTypeTag = input.fileType === "application/pdf" ? "pdf" : "docx";
  let saved: { text: string; extraction: DocumentExtractionResult };

  try {
    if (!input.attempt) await updatePolicyDocument(input.policyDocumentId, { processing_status: "extracting" });
  } catch (err) {
    // Nothing is downloaded or parsed when the document row cannot be updated.
    reportServerError(err, {
      component: "document_processing",
      operation: "extract_document_text",
      failure_scope: "persistence",
      file_type: fileTypeTag,
    });
    throw new DocumentExtractionError(err instanceof Error ? err.message : "Extraction failed.", "processing_error", false);
  }

  const progress: ExtractionProgress = { stage: "read" };
  try {
    // A Buffer view over the caller's bytes (no copy). pdf-parse copies a Buffer into its own
    // Uint8Array before pdf.js sees it, and mammoth only reads it, so the caller's bytes stay intact.
    const buffer = input.fileBytes
      ? Buffer.from(input.fileBytes.buffer, input.fileBytes.byteOffset, input.fileBytes.byteLength)
      // R2: a document read back from Storage is validated as strictly as an upload, using its own
      // database row (company, policy, path, name, type, size); the bytes are the validated bytes.
      : await readValidatedStoredPolicyDocument(input);
    progress.stage = "parse";
    let text: string;
    let format: "pdf" | "docx";
    let pageCount: number | null = null;
    let hints: { blocks?: BlockHint[]; pages?: PageSpanHint[] };

    if (input.fileType === "application/pdf") {
      const pdf = await extractPdf(buffer, progress);
      ({ text, pageCount } = pdf);
      format = "pdf";
      hints = { pages: pdf.pageSpans };
    } else if (input.fileType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
      const docx = await extractDocx(buffer, progress);
      text = docx.text;
      format = "docx";
      hints = { blocks: docx.blocks };
    } else {
      throw new Error(`${UNSUPPORTED_TYPE_PREFIX}${input.fileType}`);
    }

    if (!text || text.trim().length < MIN_EXTRACTED_TEXT_LENGTH) {
      throw new Error(TEXT_TOO_SHORT_MESSAGE);
    }

    // Checked on the normalized text, which is exactly what is saved, so normalization cannot be
    // used to get past the limit.
    if (text.length > MAX_EXTRACTED_TEXT_LENGTH) {
      throw new Error(DOCUMENT_EXTRACTION_LIMIT_MESSAGES.textTooLong);
    }

    progress.stage = "save";
    // Structure is reported, never required: a structure failure leaves the text ready.
    const extraction = buildExtractionResult({ format, text, pageCount, hints });

    // Inconsistent extraction metadata (version, hash, parsers, page count) fails the extraction.
    const metadata = prepareExtractionMetadata(extraction, { format, maxTextLength: MAX_EXTRACTED_TEXT_LENGTH, maxPdfPages: MAX_PDF_PAGES });

    // A structure row for different text would block the text change (and must never stay current).
    // A retry attempt (R4b.1) never deletes: the delete cannot be scoped to the attempt, and a stale
    // attempt would otherwise remove the structure of a later attempt that already completed. A
    // retryable (failed or interrupted) document holds no structure row, and if one unexpectedly
    // existed for other text, the composite foreign key (ON UPDATE NO ACTION) refuses the text change
    // below, so the attempt fails closed and is marked failed.
    if (!input.attempt) await removeStaleDocumentStructure(input.policyDocumentId, metadata.text_sha256);

    await updatePolicyDocument(input.policyDocumentId, { ...metadata, processing_status: "ready" }, input.attempt);

    saved = { text, extraction };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Extraction failed.";
    let markedFailed = false;
    try {
      await updatePolicyDocument(input.policyDocumentId, { processing_status: "failed" }, input.attempt);
      markedFailed = true;
    } catch (statusError) {
      // The document keeps its previous status; the original extraction error is still thrown.
      reportServerError(statusError, {
        component: "document_processing",
        operation: "mark_extraction_failed",
        failure_scope: "persistence",
        file_type: fileTypeTag,
      });
    }
    reportServerError(err, {
      component: "document_processing",
      operation: "extract_document_text",
      failure_scope: "extraction",
      file_type: fileTypeTag,
    });
    logExtractionFailureInDevelopment(err, fileTypeTag);
    throw new DocumentExtractionError(message, classifyExtractionFailure(err, progress.stage), markedFailed);
  }

  // The text and metadata are saved and the document is "ready". The structure row is written
  // separately and never fails the extraction: persistDocumentStructure does not throw, reports a
  // failure by code only, and can be called again to repair a missing or failed row.
  // A retry attempt passes its token, so the row is written only while this attempt's text is current.
  const structurePersistence = await persistDocumentStructure({
    policyDocumentId: input.policyDocumentId,
    extraction: saved.extraction,
    ...(input.attempt ? { attempt: input.attempt } : {}),
  });
  return { ...saved, structurePersistence };
}

// Legacy in-memory extraction used by the AI content pipeline tests.
// Returns inline content when available; used only in unit test/mock paths.
export function extractTextFromDocument(file: File | UploadLikeFile): Promise<string> {
  return new Promise((resolve, reject) => {
    if ("content" in file) {
      resolve(file.content);
      return;
    }

    if (file.name && file.type) {
      if (!SUPPORTED_MIME_TYPES.has(file.type)) {
        reject(new Error("Unsupported document type."));
        return;
      }
      reject(new Error("Binary File objects require extractAndPersistDocumentText."));
      return;
    }

    reject(new Error("Text extraction failed."));
  });
}

export { SUPPORTED_MIME_TYPES };

export function analyzeDocumentStructure(document: PolicyDocumentMetadata, text: string): PolicyAnalysis {
  const lines = text.split(". ");
  const topics = ["Emergency response", "Hazard reporting", "Personal protective equipment"].slice(0, Math.min(3, lines.length));
  const estimatedReadingTimeMinutes = Math.max(5, Math.ceil(text.split(" ").length / 200));

  return {
    documentId: document.id,
    pagesAnalyzed: document.pages,
    topics,
    estimatedReadingTimeMinutes,
    majorSections: ["Introduction", "Risk controls", "Incident response"],
    sentiment: "Neutral",
    potentialAmbiguities: ["When should employees escalate a hazard?"],
    potentialSafetySensitiveStatements: ["Do not block emergency exits."],
    status: "AI_GENERATED",
  };
}

export function validateDocumentExtraction(text: string): boolean {
  return Boolean(text && text.trim().length > 20);
}
