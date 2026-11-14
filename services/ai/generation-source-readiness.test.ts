import { describe, expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import {
  checkGenerationSourceReadiness,
  GENERATION_MIN_SOURCE_TEXT_LENGTH,
  GENERATION_SOURCE_COLUMNS,
  SOURCE_NOT_READY_CODE,
  SOURCE_NOT_READY_MESSAGE,
  type GenerationSourceDocument,
} from "@/services/ai/generation-source-readiness.service";
import { hashCanonicalText } from "@/services/ai/document-structure.service";
import { EXTRACTION_VERSION } from "@/services/ai/document-extraction-v2";

// Phase 8 Stage 2E.2: the shared source-readiness gate for AI generation.

const TEXT = "Emergency exits and escape routes must be kept clear of stock, pallets and waste at all times.";
const EXPECTED = { companyId: "company-a", policyId: "policy-1" };
const ready = (overrides: Partial<GenerationSourceDocument> = {}): GenerationSourceDocument => ({
  id: "doc-1", company_id: "company-a", policy_id: "policy-1", processing_status: "ready",
  extraction_version: 2, text_sha256: hashCanonicalText(TEXT), extracted_text: TEXT, ...overrides,
});
const check = (overrides: Partial<GenerationSourceDocument> = {}) => checkGenerationSourceReadiness(ready(overrides), EXPECTED);

describe("checkGenerationSourceReadiness", () => {
  it("accepts a ready extraction-v2 document whose hash matches its text", () => {
    expect(check()).toEqual({ ready: true, sourceText: TEXT, textSha256: hashCanonicalText(TEXT), extractionVersion: 2 });
    expect(EXTRACTION_VERSION).toBe(2);
  });

  it.each([
    ["a queued document", { processing_status: "queued" }, "source_not_extracted"],
    ["an extracting document", { processing_status: "extracting" }, "source_not_extracted"],
    ["a failed document", { processing_status: "failed" }, "source_not_extracted"],
    ["a document with no status", { processing_status: null }, "source_not_extracted"],
    ["a legacy document (no extraction version)", { extraction_version: null, text_sha256: null }, "source_legacy_extraction"],
    ["an unsupported extraction version", { extraction_version: 3 }, "source_unsupported_extraction_version"],
    ["a version-1 extraction", { extraction_version: 1 }, "source_unsupported_extraction_version"],
    ["a missing hash", { text_sha256: null }, "source_hash_missing"],
    ["an empty hash", { text_sha256: "" }, "source_hash_missing"],
    ["an uppercase hash", { text_sha256: hashCanonicalText(TEXT).toUpperCase() }, "source_hash_malformed"],
    ["a truncated hash", { text_sha256: hashCanonicalText(TEXT).slice(0, 63) }, "source_hash_malformed"],
    ["a non-hex hash", { text_sha256: "z".repeat(64) }, "source_hash_malformed"],
    ["missing text", { extracted_text: null }, "source_text_missing"],
    ["empty text", { extracted_text: "" }, "source_text_missing"],
    ["text below the minimum length", { extracted_text: "too short", text_sha256: hashCanonicalText("too short") }, "source_text_too_short"],
    ["whitespace-padded text below the minimum length", { extracted_text: `   ${"x".repeat(GENERATION_MIN_SOURCE_TEXT_LENGTH - 1)}   ` }, "source_text_too_short"],
    ["a hash that does not match the text", { text_sha256: hashCanonicalText(`${TEXT} Changed.`) }, "source_hash_mismatch"],
    ["text changed after hashing", { extracted_text: `${TEXT} Changed after extraction.` }, "source_hash_mismatch"],
    ["another company's document", { company_id: "company-b" }, "source_ownership_mismatch"],
    ["another policy's document", { policy_id: "policy-2" }, "source_ownership_mismatch"],
  ])("refuses %s", (_label, overrides, code) => {
    expect(check(overrides as Partial<GenerationSourceDocument>)).toEqual({ ready: false, code });
  });

  it("keeps the minimum length (50 characters) the route and worker used before", () => {
    expect(GENERATION_MIN_SOURCE_TEXT_LENGTH).toBe(50);
    const exactly = "x".repeat(50);
    expect(check({ extracted_text: exactly, text_sha256: hashCanonicalText(exactly) })).toMatchObject({ ready: true });
  });

  it("uses the canonical hash: SHA-256 of the UTF-8 text, exactly as extraction persists it", () => {
    const unicode = "Fire doors must never be wedged open — résumé ✓ 防火门必须保持关闭 at every site.";
    const expectedHash = createHash("sha256").update(Buffer.from(unicode, "utf8")).digest("hex");
    expect(hashCanonicalText(unicode)).toBe(expectedHash);
    expect(check({ extracted_text: unicode, text_sha256: expectedHash })).toMatchObject({ ready: true });
    // A different normalisation of the same visible text is different text, and is refused.
    expect(check({ extracted_text: unicode.normalize("NFD"), text_sha256: expectedHash })).toEqual({ ready: false, code: "source_hash_mismatch" });
  });

  it("checks ownership first, so another company's document reveals nothing else about itself", () => {
    expect(check({ company_id: "company-b", processing_status: "failed", extraction_version: null })).toEqual({ ready: false, code: "source_ownership_mismatch" });
  });

  it("returns fixed codes only: never text, hashes or identifiers", () => {
    const results = [check({ text_sha256: hashCanonicalText("other") }), check({ extraction_version: null }), check({ processing_status: "failed" })];
    const serialised = JSON.stringify(results);
    expect(serialised).not.toContain(TEXT.slice(0, 20));
    expect(serialised).not.toMatch(/[0-9a-f]{64}/);
    expect(serialised).not.toContain("doc-1");
    expect(SOURCE_NOT_READY_CODE).toBe("source_not_ready");
    expect(SOURCE_NOT_READY_MESSAGE).not.toMatch(/[0-9a-f]{64}|doc-|company-/);
  });

  it("selects exactly the columns it needs", () => {
    expect(GENERATION_SOURCE_COLUMNS.split(", ").sort()).toEqual(["company_id", "extracted_text", "extraction_version", "id", "policy_id", "processing_status", "text_sha256"]);
  });
});
