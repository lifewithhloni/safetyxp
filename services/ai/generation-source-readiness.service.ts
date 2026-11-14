import { hashCanonicalText } from "@/services/ai/document-structure.service";
import { EXTRACTION_VERSION } from "@/services/ai/document-extraction-v2";

/**
 * Phase 8 Stage 2E.2: the source-readiness gate for AI generation.
 *
 * A policy document may be used as generation source only when it is the expected company's and
 * policy's document, its extraction finished (`ready`), it was extracted by the supported version
 * (2), it carries a well-formed text hash, its text is long enough, and the hash recomputed from the
 * stored text (with the same canonical hashing extraction used) equals the recorded hash.
 *
 * Used by POST /api/ai/generate before a job is created or released, and by the worker before any
 * provider is created. Legacy documents (no extraction-v2 metadata) are never ready here; they need
 * a separately approved upgrade. Results carry fixed codes only: never text, hashes or identifiers.
 */

/** The existing minimum source length (previously a literal in the route and the worker). */
export const GENERATION_MIN_SOURCE_TEXT_LENGTH = 50;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The columns the gate needs. Callers select exactly these. */
export const GENERATION_SOURCE_COLUMNS = "id, company_id, policy_id, processing_status, extraction_version, text_sha256, extracted_text";

export type GenerationSourceDocument = {
  id: string;
  company_id: string;
  policy_id: string;
  processing_status: string | null;
  extraction_version: number | null;
  text_sha256: string | null;
  extracted_text: string | null;
};

export type GenerationSourceNotReadyCode =
  | "source_ownership_mismatch"
  | "source_not_extracted"
  | "source_legacy_extraction"
  | "source_unsupported_extraction_version"
  | "source_hash_missing"
  | "source_hash_malformed"
  | "source_text_missing"
  | "source_text_too_short"
  | "source_hash_mismatch";

export type GenerationSourceReadiness =
  | { ready: true; sourceText: string; textSha256: string; extractionVersion: typeof EXTRACTION_VERSION }
  | { ready: false; code: GenerationSourceNotReadyCode };

/**
 * Checks one document against the gate. Pure and deterministic. The order puts the cheap and the
 * ownership checks first; the hash is recomputed last, over the complete stored text.
 */
export function checkGenerationSourceReadiness(
  document: GenerationSourceDocument,
  expected: { companyId: string; policyId: string },
): GenerationSourceReadiness {
  const notReady = (code: GenerationSourceNotReadyCode): GenerationSourceReadiness => ({ ready: false, code });

  if (document.company_id !== expected.companyId || document.policy_id !== expected.policyId) return notReady("source_ownership_mismatch");
  if (document.processing_status !== "ready") return notReady("source_not_extracted");
  if (document.extraction_version === null || document.extraction_version === undefined) return notReady("source_legacy_extraction");
  if (document.extraction_version !== EXTRACTION_VERSION) return notReady("source_unsupported_extraction_version");
  if (document.text_sha256 === null || document.text_sha256 === undefined || document.text_sha256 === "") return notReady("source_hash_missing");
  if (typeof document.text_sha256 !== "string" || !SHA256_HEX.test(document.text_sha256)) return notReady("source_hash_malformed");
  if (typeof document.extracted_text !== "string" || document.extracted_text.length === 0) return notReady("source_text_missing");
  if (document.extracted_text.trim().length < GENERATION_MIN_SOURCE_TEXT_LENGTH) return notReady("source_text_too_short");
  if (hashCanonicalText(document.extracted_text) !== document.text_sha256) return notReady("source_hash_mismatch");

  return { ready: true, sourceText: document.extracted_text, textSha256: document.text_sha256, extractionVersion: EXTRACTION_VERSION };
}

/** The fixed, content-free message and code returned to API callers for any not-ready source. */
export const SOURCE_NOT_READY_CODE = "source_not_ready";
export const SOURCE_NOT_READY_MESSAGE =
  "This policy document is not ready for AI generation. Only documents whose text extraction has completed with the current extraction version can be used.";
