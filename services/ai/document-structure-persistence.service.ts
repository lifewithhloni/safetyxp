import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import {
  DOCUMENT_STRUCTURE_VERSION,
  hashCanonicalText,
  hashDocumentStructure,
  validateDocumentStructure,
  type DocumentFormat,
  type DocumentStructure,
} from "@/services/ai/document-structure.service";
import { EXTRACTION_VERSION, PARSER_VERSIONS, type DocumentExtractionResult } from "@/services/ai/document-extraction-v2";

/**
 * Persistence of version 2 extraction results (Phase 8, Gate 2c-5; schema: migration 030).
 *
 * Two writes, as migration 030 is designed:
 *   1. policy_documents: the canonical text and its extraction metadata, in one UPDATE (the hash
 *      trigger checks text_sha256 against the text in that same statement). Done by
 *      extractAndPersistDocumentText with prepareExtractionMetadata's values.
 *   2. policy_document_structures: one row per document, upserted by persistDocumentStructure. Its
 *      composite foreign key binds the row to the document's company and current text hash.
 *
 * Validation happens before anything is written. Invalid extraction metadata fails the extraction
 * (the existing failure model). An invalid or failed structure is stored as "failed" with a fixed,
 * content-free code; it never becomes a ready (or plain-text fallback) structure. A structure write
 * failure never fails the extraction: the text stays ready and the write can simply be repeated.
 * Nothing here logs or reports document content.
 */

export const STRUCTURE_FAILURE_CODE_PATTERN = /^[a-z_]{1,64}$/;

/** Fixed failure codes added by this module (G2a and G2b codes are stored as they are). */
export const STRUCTURE_PERSISTENCE_CODES = {
  invalidStructure: "structure_validation_failed",
  unknownFailure: "structure_error",
  documentNotFound: "document_not_found",
  documentTextMismatch: "document_text_mismatch",
  databaseError: "structure_write_failed",
  unexpectedRowCount: "structure_write_unconfirmed",
  attemptSuperseded: "attempt_superseded",
} as const;

const TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/i;

/** A timestamptz text value as microseconds since the epoch, or null when it is not one. */
function timestampMicros(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = TIMESTAMP_PATTERN.exec(value.trim());
  if (!match) return null;
  const [, date, time, fraction = "", zone] = match;
  let offset = zone.toUpperCase();
  if (offset !== "Z") offset = offset.length === 3 ? `${offset}:00` : offset.includes(":") ? offset : `${offset.slice(0, 3)}:${offset.slice(3)}`;
  const millis = Date.parse(`${date}T${time}${offset}`);
  if (!Number.isFinite(millis)) return null;
  return millis * 1000 + Number(fraction.padEnd(6, "0"));
}

/**
 * Whether two timestamptz values are the same instant, at PostgreSQL's microsecond precision and
 * regardless of the text form (offset, "T" or space, trailing zeros). Unparseable values never match.
 */
export function isSameProcessingInstant(a: unknown, b: unknown): boolean {
  const left = timestampMicros(a);
  const right = timestampMicros(b);
  return left !== null && right !== null && left === right;
}

export class ExtractionMetadataError extends Error {
  constructor(readonly code: string) {
    super(`The extraction result is not valid for persistence (${code}).`);
    this.name = "ExtractionMetadataError";
  }
}

/** The extraction metadata written to policy_documents together with the text. */
export interface PolicyDocumentExtractionMetadata {
  extracted_text: string;
  extraction_version: typeof EXTRACTION_VERSION;
  text_sha256: string;
  parser_versions: Record<string, string>;
  page_count: number | null;
}

/** The structure columns of a policy_document_structures row (identity columns are added on write). */
export type StructureRecord =
  | { structure_status: "ready"; structure: DocumentStructure; structure_sha256: string; failure_code: null }
  | { structure_status: "failed"; structure: null; structure_sha256: null; failure_code: string };

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Checks the extraction-level metadata of a version 2 result and returns the policy_documents values.
 * Throws ExtractionMetadataError (a fixed code, no content) when anything is inconsistent.
 */
export function prepareExtractionMetadata(
  extraction: DocumentExtractionResult,
  expected: { format: DocumentFormat; maxTextLength: number; maxPdfPages: number },
): PolicyDocumentExtractionMetadata {
  const fail = (code: string): never => {
    throw new ExtractionMetadataError(code);
  };

  if (extraction.extractionVersion !== EXTRACTION_VERSION) fail("invalid_extraction_version");
  if (extraction.format !== expected.format) fail("invalid_format");
  if (typeof extraction.text !== "string" || extraction.text.trim().length === 0) fail("invalid_text");
  if (extraction.text.length > expected.maxTextLength) fail("text_too_long");
  if (typeof extraction.textSha256 !== "string" || !SHA256_HEX.test(extraction.textSha256)) fail("invalid_text_sha256");
  if (hashCanonicalText(extraction.text) !== extraction.textSha256) fail("text_sha256_mismatch");

  const parsers = extraction.parserVersions;
  if (!isPlainObject(parsers)) fail("invalid_parser_versions");
  const entries = Object.entries(parsers);
  const installed = Object.entries(PARSER_VERSIONS[expected.format]);
  if (
    entries.length === 0
    || entries.some(([name, version]) => name.length === 0 || typeof version !== "string" || version.length === 0)
    || entries.length !== installed.length
    || installed.some(([name, version]) => parsers[name] !== version)
  ) {
    fail("invalid_parser_versions");
  }

  const pages = extraction.pageCount;
  if (expected.format === "pdf") {
    if (typeof pages !== "number" || !Number.isInteger(pages) || pages < 1 || pages > expected.maxPdfPages) fail("invalid_page_count");
  } else if (pages !== null) {
    fail("invalid_page_count");
  }

  return {
    extracted_text: extraction.text,
    extraction_version: EXTRACTION_VERSION,
    text_sha256: extraction.textSha256,
    parser_versions: Object.fromEntries(entries) as Record<string, string>,
    page_count: pages,
  };
}

/**
 * G2a's page provenance rule (buildDocumentStructure step 6), for elements and sections alike:
 * pageStart is the verified page holding the item's first character and pageEnd the page holding
 * its last, each null on its own when that character lies outside every non-empty page span (e.g.
 * a section that ends on the separator between two pages: pageStart set, pageEnd null). So each
 * value is independently null or a page 1..pageCount, and when both are set they are in order.
 * DOCX has no pages at all. Nothing is inferred or filled in here.
 */
function hasValidPageProvenance(structure: DocumentStructure, format: DocumentFormat, pageCount: number | null): boolean {
  const validPage = (page: unknown) => page === null || (typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= pageCount!);
  return [...structure.elements, ...structure.sections].every((item) => {
    if (format === "docx" || pageCount === null) return item.pageStart === null && item.pageEnd === null;
    if (!validPage(item.pageStart) || !validPage(item.pageEnd)) return false;
    return item.pageStart === null || item.pageEnd === null || item.pageStart <= item.pageEnd;
  });
}

/**
 * The structure columns for a version 2 result whose extraction metadata already passed
 * prepareExtractionMetadata. Never throws. A ready structure is re-validated independently (G2a
 * validator, versions, text binding, empty hintIssues, page provenance, hash over the exact JSON
 * that is sent); if anything fails it is stored as "failed", never as ready.
 */
export function prepareStructureRecord(extraction: DocumentExtractionResult): StructureRecord {
  const failed = (code: string): StructureRecord => ({
    structure_status: "failed", structure: null, structure_sha256: null,
    failure_code: STRUCTURE_FAILURE_CODE_PATTERN.test(code) ? code : STRUCTURE_PERSISTENCE_CODES.unknownFailure,
  });

  try {
    if (extraction.structureStatus !== "ready") {
      return failed(extraction.structureFailure?.code ?? STRUCTURE_PERSISTENCE_CODES.unknownFailure);
    }
    const structure = extraction.structure;
    if (!structure || !isPlainObject(structure)) return failed(STRUCTURE_PERSISTENCE_CODES.invalidStructure);
    if (
      structure.structureVersion !== DOCUMENT_STRUCTURE_VERSION
      || structure.extractionVersion !== EXTRACTION_VERSION
      || structure.textSha256 !== extraction.textSha256
      || structure.format !== extraction.format
      || structure.textLength !== extraction.text.length
      || !Array.isArray(structure.hintIssues) || structure.hintIssues.length !== 0
      || !validateDocumentStructure(extraction.text, structure).valid
      || !hasValidPageProvenance(structure, extraction.format, extraction.pageCount)
    ) {
      return failed(STRUCTURE_PERSISTENCE_CODES.invalidStructure);
    }

    // The stored JSONB is exactly JSON.stringify(structure). hashDocumentStructure hashes canonical
    // JSON with sorted keys, so the hash is unaffected by JSONB key order; requiring it to survive a
    // JSON round trip rules out anything JSON cannot represent (undefined, NaN, ...).
    const sent = JSON.parse(JSON.stringify(structure)) as DocumentStructure;
    const structureSha256 = hashDocumentStructure(structure);
    if (hashDocumentStructure(sent) !== structureSha256 || !validateDocumentStructure(extraction.text, sent).valid) {
      return failed(STRUCTURE_PERSISTENCE_CODES.invalidStructure);
    }
    return { structure_status: "ready", structure: sent, structure_sha256: structureSha256, failure_code: null };
  } catch {
    return failed(STRUCTURE_PERSISTENCE_CODES.invalidStructure);
  }
}

/**
 * Removes a structure row whose text hash differs from the text about to be saved. Without this,
 * the composite foreign key (ON UPDATE NO ACTION) would refuse the text change; with it, a structure
 * for earlier text can never sit next to new text. A row for the same hash is kept (idempotent retry).
 * Throws on a database error, before the text is written.
 */
export async function removeStaleDocumentStructure(policyDocumentId: string, textSha256: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("policy_document_structures")
    .delete()
    .eq("policy_document_id", policyDocumentId)
    .neq("text_sha256", textSha256);
  if (error) {
    throw new Error(`Failed to remove a stale document structure (${error.code ?? "unknown"}).`);
  }
}

export type StructurePersistenceResult =
  | { status: "persisted"; structureStatus: "ready" | "failed"; failureCode: string | null }
  | { status: "not_persisted"; code: string };

/**
 * Writes (insert or replace) the document's structure row. The company and text hash come from the
 * document row itself (created by the upload route from the verified admin's company), and the
 * stored text hash must equal this extraction's hash. Requires exactly one row written.
 * Never throws: a failure is reported (codes only) and returned, and calling it again repairs it.
 *
 * With an attempt (a retry, R4b.1), the row is written only while the document is "ready" with this
 * attempt's processing_started_at, i.e. this attempt's own attempt-scoped "ready" write is the current
 * one; otherwise nothing is written ("attempt_superseded"). A "ready" document cannot be claimed by
 * claim_policy_document_extraction, so ownership cannot move between this check and the write.
 */
export async function persistDocumentStructure(input: {
  policyDocumentId: string;
  extraction: DocumentExtractionResult;
  attempt?: { processingStartedAt: string };
}): Promise<StructurePersistenceResult> {
  const fileType = input.extraction.format;
  const notPersisted = (code: string, error?: unknown): StructurePersistenceResult => {
    reportServerError(error ?? new Error(`Document structure was not persisted (${code}).`), {
      component: "document_processing",
      operation: "persist_document_structure",
      failure_scope: "structure_persistence",
      file_type: fileType,
      error_code: code,
    });
    return { status: "not_persisted", code };
  };

  try {
    const record = prepareStructureRecord(input.extraction);

    // With an attempt, the attempt columns are read too; without one, the read is unchanged.
    const { data: documents, error: readError } = input.attempt
      ? await supabaseAdmin
        .from("policy_documents")
        .select("id, company_id, text_sha256, extraction_version, processing_status, processing_started_at")
        .eq("id", input.policyDocumentId)
      : await supabaseAdmin
        .from("policy_documents")
        .select("id, company_id, text_sha256, extraction_version")
        .eq("id", input.policyDocumentId);
    if (readError) return notPersisted(STRUCTURE_PERSISTENCE_CODES.databaseError);
    const rows: Array<Record<string, unknown>> = Array.isArray(documents) ? documents : [];
    if (rows.length !== 1 || rows[0]?.id !== input.policyDocumentId || typeof rows[0]?.company_id !== "string") {
      return notPersisted(STRUCTURE_PERSISTENCE_CODES.documentNotFound);
    }
    const document = rows[0] as {
      id: string; company_id: string; text_sha256: string | null; extraction_version: number | null;
      processing_status?: unknown; processing_started_at?: unknown;
    };
    if (
      input.attempt
      && (document.processing_status !== "ready" || !isSameProcessingInstant(document.processing_started_at, input.attempt.processingStartedAt))
    ) {
      return notPersisted(STRUCTURE_PERSISTENCE_CODES.attemptSuperseded);
    }
    if (document.extraction_version !== EXTRACTION_VERSION || document.text_sha256 !== input.extraction.textSha256) {
      return notPersisted(STRUCTURE_PERSISTENCE_CODES.documentTextMismatch);
    }

    const { data: written, error: writeError } = await supabaseAdmin
      .from("policy_document_structures")
      .upsert(
        {
          policy_document_id: document.id,
          company_id: document.company_id,
          text_sha256: document.text_sha256,
          extraction_version: EXTRACTION_VERSION,
          structure_version: DOCUMENT_STRUCTURE_VERSION,
          ...record,
        },
        { onConflict: "policy_document_id" },
      )
      .select("policy_document_id");
    if (writeError) return notPersisted(STRUCTURE_PERSISTENCE_CODES.databaseError);
    const writtenRows = Array.isArray(written) ? written : [];
    if (writtenRows.length !== 1 || writtenRows[0]?.policy_document_id !== document.id) {
      return notPersisted(STRUCTURE_PERSISTENCE_CODES.unexpectedRowCount);
    }

    return { status: "persisted", structureStatus: record.structure_status, failureCode: record.failure_code };
  } catch (error) {
    return notPersisted(STRUCTURE_PERSISTENCE_CODES.databaseError, error);
  }
}
