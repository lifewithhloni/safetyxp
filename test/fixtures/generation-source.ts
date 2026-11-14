import { hashCanonicalText } from "@/services/ai/document-structure.service";

/**
 * Phase 8 Stage 2E.2: the extraction columns of a policy document that passes the generation
 * source-readiness gate: ready, extracted with version 2, and carrying the canonical hash of its
 * text (exactly as extraction persists it). Spread into a seeded document row.
 */
export function readyV2Source(text: string) {
  return {
    extracted_text: text,
    processing_status: "ready",
    extraction_version: 2,
    text_sha256: hashCanonicalText(text),
    parser_versions: { "test-parser": "1.0.0" },
  };
}

/**
 * Phase 8 Stage 2E.3: the source pin (migration 034) of a job created for a document whose text is
 * `text`, exactly as createAiGenerationJob records it. Spread into a seeded job row.
 */
export function sourcePinFor(text: string) {
  return {
    source_text_sha256: hashCanonicalText(text),
    source_extraction_version: 2,
  };
}
