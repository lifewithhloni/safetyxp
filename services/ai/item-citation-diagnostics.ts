/**
 * Item citation failure diagnostics (PROMPT_VERSION 1.10, option C of the key-rule short-citation
 * investigation of 2026-12-13).
 *
 * When a generated item's sourceExcerpt fails the worker's excerpt check (source_excerpt_invalid), the
 * worker records, per rejected citation: its section and index, the check's own reason, its word count,
 * whether it appears in the source exactly (ignoring the length minimum), the word count of the shortest
 * complete source sentence that contains it, and whether that sentence together with the sentence
 * directly before or after it would reach the minimum.
 *
 * Diagnostics only. findSourceExcerptFailures remains the sole authority: these comparisons run only
 * after it has rejected a citation, and nothing here is read by any acceptance decision. Every count uses
 * the validator's own countExcerptWords and every comparison its own normalizeForExcerptCheck.
 *
 * Privacy by construction: the output holds only a fixed section name, an index, an allowlisted reason
 * code, booleans, bounded integers and null. No citation text, source text or substring of either enters
 * the result; sanitizeItemCitationDiagnostics rebuilds every field from its allowlist before anything is
 * stored and returns null for anything malformed or carrying an unexpected field.
 *
 * Pure: no network, database, provider, logging or environment access.
 */

import { countExcerptWords, MIN_SOURCE_EXCERPT_WORDS, normalizeForExcerptCheck } from "@/services/ai/content-validation.service";
import { EXCERPT_FAILURE_REASONS, type ExcerptFailureReason } from "@/services/ai/validation-diagnostics";

export const ITEM_CITATION_DIAGNOSTICS_VERSION = 1 as const;

/** The generated list sections whose items carry a source excerpt. */
export const ITEM_CITATION_SECTIONS = ["lessons", "quizQuestions", "scenarios", "flashcards", "keyRules"] as const;
export type ItemCitationSection = (typeof ITEM_CITATION_SECTIONS)[number];

export const MAX_ITEM_CITATION_ENTRIES = 10;
export const MAX_ITEM_CITATION_INDEX = 10_000;
export const MAX_ITEM_CITATION_FAILED_COUNT = 1_000;
export const MAX_ITEM_CITATION_WORD_COUNT = 1_000;
/** The serialised diagnostic (10 entries of about 200 characters each) stays below this length. */
export const MAX_ITEM_CITATION_JSON_LENGTH = 3_000;

export type ItemCitationEntry = Readonly<{
  section: ItemCitationSection;
  /** Zero-based index of the item within its section. */
  index: number;
  /** The excerpt check's own reason, unchanged. */
  reason: ExcerptFailureReason;
  /** Words in the citation as countExcerptWords counts them, capped. */
  wordCount: number;
  /** The citation occurs in the source under the validator's normalisation, whatever its length. */
  verbatimInSource: boolean;
  /** Words in the shortest complete source sentence containing the citation; null when none contains it. */
  containingSentenceWordCount: number | null;
  /**
   * The containing sentence plus the sentence directly before or after it (one continuous passage of the
   * source) would have at least MIN_SOURCE_EXCERPT_WORDS words; null when no sentence contains the citation.
   */
  adjacentSentenceReachesMinimum: boolean | null;
}>;

export type ItemCitationDiagnostics = Readonly<{
  version: typeof ITEM_CITATION_DIAGNOSTICS_VERSION;
  failedCount: number;
  entries: readonly ItemCitationEntry[];
  truncated: boolean;
}>;

const TOP_LEVEL_KEYS = ["version", "failedCount", "entries", "truncated"] as const;
const ENTRY_KEYS = ["section", "index", "reason", "wordCount", "verbatimInSource", "containingSentenceWordCount", "adjacentSentenceReachesMinimum"] as const;

const isOneOf = <T extends string>(value: unknown, list: readonly T[]): value is T => typeof value === "string" && (list as readonly string[]).includes(value);
const boundedIndex = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_ITEM_CITATION_INDEX ? value : null;
const cappedInteger = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, max) : null;
const hasOnlyKeys = (record: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(record).every((key) => allowed.includes(key)) && Object.getOwnPropertySymbols(record).length === 0;

/** A numbered section heading on its own line ("3. Responsibilities", "4.2 Storage"). */
const NUMBERED_HEADING = /^\s*\d+(?:\.\d+)*\.?\s+\S/;
/** A sentence ends at ".", "!" or "?" followed by whitespace. */
const SENTENCE_END = /(?<=[.!?])\s+/;

/**
 * The source as consecutive sentences, grouped into continuous blocks, under the validator's normalisation.
 * Blank lines and numbered heading lines end a block (a heading is its own block), so a heading is never
 * counted as part of the sentence that follows it. Line breaks inside a paragraph are soft wraps.
 */
export function sourceSentenceBlocks(sourceText: string): string[][] {
  const blocks: string[][] = [];
  let paragraph: string[] = [];
  const flush = () => {
    const text = normalizeForExcerptCheck(paragraph.join(" "));
    if (text) blocks.push(text.split(SENTENCE_END).filter(Boolean));
    paragraph = [];
  };
  for (const line of sourceText.split(/\r\n|\r|\n/)) {
    if (line.trim().length === 0) { flush(); continue; }
    if (NUMBERED_HEADING.test(line)) {
      // A heading is one unit of its own: its number ("1.") is not a sentence end.
      flush();
      const heading = normalizeForExcerptCheck(line);
      if (heading) blocks.push([heading]);
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

function describeCitation(
  section: ItemCitationSection,
  index: number,
  reason: ExcerptFailureReason,
  excerpt: string,
  normalizedSource: string,
  blocks: readonly string[][],
): ItemCitationEntry {
  const citation = normalizeForExcerptCheck(excerpt);
  const verbatimInSource = citation.length > 0 && normalizedSource.includes(citation);
  let shortest: number | null = null;
  let adjacentReaches: boolean | null = null;
  if (verbatimInSource) {
    for (const sentences of blocks) {
      for (let position = 0; position < sentences.length; position += 1) {
        const sentence = sentences[position];
        if (!sentence.includes(citation)) continue;
        const words = countExcerptWords(sentence);
        if (shortest === null || words < shortest) shortest = words;
        // The sentence with the one directly before it, or directly after it, in the same continuous block.
        const passages = [
          position > 0 ? `${sentences[position - 1]} ${sentence}` : null,
          position < sentences.length - 1 ? `${sentence} ${sentences[position + 1]}` : null,
        ];
        const reaches = passages.some((passage) =>
          passage !== null && countExcerptWords(passage) >= MIN_SOURCE_EXCERPT_WORDS && normalizedSource.includes(passage));
        adjacentReaches = (adjacentReaches ?? false) || reaches;
      }
    }
  }
  return Object.freeze({
    section,
    index,
    reason,
    wordCount: Math.min(countExcerptWords(excerpt), MAX_ITEM_CITATION_WORD_COUNT),
    verbatimInSource,
    containingSentenceWordCount: shortest === null ? null : Math.min(shortest, MAX_ITEM_CITATION_WORD_COUNT),
    adjacentSentenceReachesMinimum: adjacentReaches,
  });
}

function bounded(diagnostics: ItemCitationDiagnostics): ItemCitationDiagnostics {
  let entries = diagnostics.entries.slice(0, MAX_ITEM_CITATION_ENTRIES);
  let truncated = diagnostics.truncated || entries.length < diagnostics.entries.length;
  const build = () => Object.freeze({ ...diagnostics, entries: Object.freeze(entries), truncated });
  let result = build();
  while (entries.length > 0 && JSON.stringify(result).length > MAX_ITEM_CITATION_JSON_LENGTH) {
    entries = entries.slice(0, -1);
    truncated = true;
    result = build();
  }
  return result;
}

/**
 * Describes each item citation the excerpt check rejected. `failures` is that check's own result (its
 * index points into `items`) and is the only thing that selects which citations are described. Returns
 * null when there is nothing to describe or the input is not usable.
 */
export function buildItemCitationDiagnostics(input: {
  items: readonly { section: string; index: number; excerpt: string | undefined }[];
  failures: readonly { index: number; reason: ExcerptFailureReason }[];
  sourceText: string;
}): ItemCitationDiagnostics | null {
  const { items, failures, sourceText } = input;
  if (!Array.isArray(items) || !Array.isArray(failures) || failures.length === 0) return null;
  if (typeof sourceText !== "string" || sourceText.trim().length === 0) return null;

  const normalizedSource = normalizeForExcerptCheck(sourceText);
  const blocks = sourceSentenceBlocks(sourceText);
  const entries: ItemCitationEntry[] = [];
  for (const failure of failures.slice(0, MAX_ITEM_CITATION_ENTRIES)) {
    const position = typeof failure?.index === "number" && Number.isInteger(failure.index) ? failure.index : -1;
    const item = position >= 0 ? items[position] : undefined;
    if (!item || !isOneOf(item.section, ITEM_CITATION_SECTIONS) || !isOneOf(failure.reason, EXCERPT_FAILURE_REASONS)) continue;
    const index = boundedIndex(item.index);
    if (index === null) continue;
    entries.push(describeCitation(item.section, index, failure.reason, typeof item.excerpt === "string" ? item.excerpt : "", normalizedSource, blocks));
  }
  return bounded({
    version: ITEM_CITATION_DIAGNOSTICS_VERSION,
    failedCount: cappedInteger(failures.length, MAX_ITEM_CITATION_FAILED_COUNT) ?? 0,
    entries,
    truncated: entries.length < failures.length,
  });
}

/**
 * The final gate before the diagnostic is stored: rebuilds it field by field from allowlists. Returns
 * null for anything malformed and for any unexpected field.
 */
export function sanitizeItemCitationDiagnostics(value: unknown): ItemCitationDiagnostics | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!hasOnlyKeys(record, TOP_LEVEL_KEYS)) return null;
  if (record.version !== ITEM_CITATION_DIAGNOSTICS_VERSION) return null;
  const failedCount = cappedInteger(record.failedCount, MAX_ITEM_CITATION_FAILED_COUNT);
  if (failedCount === null || typeof record.truncated !== "boolean" || !Array.isArray(record.entries)) return null;
  if (record.entries.length > MAX_ITEM_CITATION_ENTRIES) return null;

  const entries: ItemCitationEntry[] = [];
  for (const item of record.entries as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (!hasOnlyKeys(entry, ENTRY_KEYS)) return null;
    const index = boundedIndex(entry.index);
    const wordCount = cappedInteger(entry.wordCount, MAX_ITEM_CITATION_WORD_COUNT);
    const sentenceWords = entry.containingSentenceWordCount === null ? null : cappedInteger(entry.containingSentenceWordCount, MAX_ITEM_CITATION_WORD_COUNT);
    if (!isOneOf(entry.section, ITEM_CITATION_SECTIONS) || index === null || !isOneOf(entry.reason, EXCERPT_FAILURE_REASONS) || wordCount === null) return null;
    if (typeof entry.verbatimInSource !== "boolean") return null;
    if (entry.containingSentenceWordCount !== null && sentenceWords === null) return null;
    if (entry.adjacentSentenceReachesMinimum !== null && typeof entry.adjacentSentenceReachesMinimum !== "boolean") return null;
    // Consistency: the sentence fields exist only for a citation found in the source, and together.
    if ((sentenceWords === null) !== (entry.adjacentSentenceReachesMinimum === null)) return null;
    if (!entry.verbatimInSource && sentenceWords !== null) return null;
    entries.push(Object.freeze({
      section: entry.section,
      index,
      reason: entry.reason,
      wordCount,
      verbatimInSource: entry.verbatimInSource,
      containingSentenceWordCount: sentenceWords,
      adjacentSentenceReachesMinimum: entry.adjacentSentenceReachesMinimum as boolean | null,
    }));
  }
  return bounded({ version: ITEM_CITATION_DIAGNOSTICS_VERSION, failedCount, entries, truncated: record.truncated });
}
