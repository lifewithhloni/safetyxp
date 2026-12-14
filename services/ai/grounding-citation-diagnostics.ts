/**
 * Grounding citation failure diagnostics (PROMPT_VERSION 1.9, option E of the grounding citation
 * investigation of 2026-12-13).
 *
 * When a grounding source reference fails the worker's exact-quote check (grounding_reference_invalid),
 * the worker records, per failed citation, WHY it most likely failed: whether it would have matched with
 * quotation-mark or dash variants folded, with page header/footer lines taken out of the source, whether
 * it occurs in the generated content instead, whether it is one of the prompt example sentences, whether
 * it contains an ellipsis, and the longest run of its words found in the source, as a percentage.
 *
 * Diagnostics only. The exact-quote check (findSourceExcerptFailures) remains the sole authority: these
 * comparisons run only after it has rejected a citation, on private copies, and their results are never
 * read by any acceptance decision. Nothing here normalises the source for acceptance, strips anything
 * from the stored source, or accepts a near match.
 *
 * Privacy by construction: the output holds only an index, an allowlisted reason code, booleans and
 * bounded integers. No citation text, source text, substring of either, prompt or model response text
 * enters the result; sanitizeGroundingCitationDiagnostics rebuilds every field from its allowlist before
 * anything is stored and returns null for anything malformed.
 *
 * Pure: no network, database, provider, logging or environment access.
 */

import { normalizeForExcerptCheck } from "@/services/ai/content-validation.service";
import { GROUNDING_NEUTRAL_EXAMPLE_EXCERPT } from "@/services/ai/prompts/grounding.prompt";
import { LIST_PROMPT_EXAMPLE_EXCERPT } from "@/services/ai/prompts/source-reference.guidance";
import { EXCERPT_FAILURE_REASONS, type ExcerptFailureReason } from "@/services/ai/validation-diagnostics";

export const GROUNDING_CITATION_DIAGNOSTICS_VERSION = 1 as const;

/** At most this many failed citations are described; the rest are counted (`truncated`). */
export const MAX_CITATION_DIAGNOSTIC_ENTRIES = 10;
export const MAX_CITATION_INDEX = 10_000;
export const MAX_CITATION_FAILED_COUNT = 1_000;
export const MAX_CITATION_WORD_COUNT = 1_000;
/** Only the first this-many words of a citation are used for the longest-run measurement. */
export const MAX_ANALYSED_CITATION_WORDS = 400;
/** Generated content walk bounds: depth, string leaves visited, characters per leaf compared. */
export const MAX_GENERATED_WALK_DEPTH = 8;
export const MAX_GENERATED_LEAVES = 5_000;
export const MAX_GENERATED_LEAF_LENGTH = 20_000;
/** A page header/footer candidate line is at most this long. */
export const MAX_PAGE_MARKER_LINE_LENGTH = 200;
/** The serialised diagnostic (10 entries of about 330 characters each) stays below this length; entries are dropped (and `truncated` set) to stay under it. */
export const MAX_CITATION_DIAGNOSTIC_JSON_LENGTH = 4_000;

export type GroundingCitationEntry = Readonly<{
  /** Zero-based index of the failed grounding source reference. */
  index: number;
  /** The exact-quote check's own reason, unchanged. */
  reason: ExcerptFailureReason;
  /** Would match if only curly/straight quotation-mark variants were folded (diagnostic comparison only). */
  quoteVariantMatch: boolean;
  /** Would match if only dash/hyphen variants were folded (diagnostic comparison only). */
  dashVariantMatch: boolean;
  /** Would match if both quotation-mark and dash variants were folded (diagnostic comparison only). */
  quoteAndDashVariantMatch: boolean;
  /** Would match a private copy of the source with repeated page header/footer lines removed. */
  pageMarkerRemovedMatch: boolean;
  /** Occurs in the generated content (outside the grounding section) under the same comparison. */
  generatedContentMatch: boolean;
  /** Is, or contains, the topical example sentence the grounding prompt showed until 1.8. */
  formerPromptExampleMatch: boolean;
  /** Is, or contains, the grounding prompt's labelled neutral example sentence (1.9). */
  neutralPromptExampleMatch: boolean;
  /** Contains "...", "…" or a spaced ". . .". */
  containsEllipsis: boolean;
  /** Longest run of consecutive citation words found in the source, as 0–100% of the analysed words. */
  longestMatchPercent: number;
  /** Words in the citation, capped at MAX_CITATION_WORD_COUNT. */
  wordCount: number;
}>;

export type GroundingCitationDiagnostics = Readonly<{
  version: typeof GROUNDING_CITATION_DIAGNOSTICS_VERSION;
  /** How many grounding citations failed the exact-quote check (capped). */
  failedCount: number;
  entries: readonly GroundingCitationEntry[];
  /** True when entries were left out (more failures than recorded, or the size bound). */
  truncated: boolean;
}>;

const BOOLEAN_FIELDS = [
  "quoteVariantMatch",
  "dashVariantMatch",
  "quoteAndDashVariantMatch",
  "pageMarkerRemovedMatch",
  "generatedContentMatch",
  "formerPromptExampleMatch",
  "neutralPromptExampleMatch",
  "containsEllipsis",
] as const;

/** The only keys a stored diagnostic may have: any other key makes the sanitiser reject the whole value. */
const TOP_LEVEL_KEYS = ["version", "failedCount", "entries", "truncated"] as const;
const ENTRY_KEYS = ["index", "reason", ...BOOLEAN_FIELDS, "longestMatchPercent", "wordCount"] as const;
const hasOnlyKeys = (record: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(record).every((key) => allowed.includes(key)) && Object.getOwnPropertySymbols(record).length === 0;

// Quotation-mark and dash variants, folded only inside these diagnostic comparisons.
const DOUBLE_QUOTE_VARIANTS = /[“”„‟″«»]/g;
const SINGLE_QUOTE_VARIANTS = /[‘’‚‛′]/g;
const DASH_VARIANTS = /[‐‑‒–—―−﹘﹣－]/g;
const ELLIPSIS = /…|\.\s*\.\s*\./;
const PAGE_NUMBER = /\bpage\s*\d+\b/i;
const STANDALONE_PAGE_MARKER = /^\s*(?:-\s*)?(?:page\s*)?\d+(?:\s*(?:of|\/)\s*\d+)?(?:\s*-)?\s*$/i;

const foldQuotes = (text: string) => text.replace(DOUBLE_QUOTE_VARIANTS, '"').replace(SINGLE_QUOTE_VARIANTS, "'");
const foldDashes = (text: string) => text.replace(DASH_VARIANTS, "-");

const isOneOf = <T extends string>(value: unknown, list: readonly T[]): value is T => typeof value === "string" && (list as readonly string[]).includes(value);
const boundedIndex = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_CITATION_INDEX ? value : null;
const cappedInteger = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, max) : null;

/**
 * The source with page header/footer lines removed (a private copy, for the comparison only). A line is
 * treated as a page marker when it is short and either is a bare page number ("3", "Page 3", "3 of 5") or
 * contains a page number and, with the number masked, occurs on at least two lines (a running header).
 */
export function withoutPageMarkerLines(sourceText: string): string {
  const lines = sourceText.split(/\r\n|\r|\n/);
  const key = (line: string) => line.trim().toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ");
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.length > MAX_PAGE_MARKER_LINE_LENGTH || !PAGE_NUMBER.test(line)) continue;
    counts.set(key(line), (counts.get(key(line)) ?? 0) + 1);
  }
  return lines
    .filter((line) => {
      if (line.length > MAX_PAGE_MARKER_LINE_LENGTH || line.trim().length === 0) return true;
      if (STANDALONE_PAGE_MARKER.test(line)) return false;
      return !(PAGE_NUMBER.test(line) && (counts.get(key(line)) ?? 0) >= 2);
    })
    .join("\n");
}

/** Every string leaf of the generated content except its `grounding` section, within the walk bounds. */
function generatedStrings(payload: unknown): string[] {
  const leaves: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (leaves.length >= MAX_GENERATED_LEAVES || depth > MAX_GENERATED_WALK_DEPTH) return;
    if (typeof value === "string") {
      leaves.push(value.slice(0, MAX_GENERATED_LEAF_LENGTH));
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (value && typeof value === "object") {
      for (const [field, item] of Object.entries(value as Record<string, unknown>)) {
        if (depth === 0 && field === "grounding") continue;
        visit(item, depth + 1);
      }
    }
  };
  visit(payload, 0);
  return leaves;
}

/** Longest run of consecutive citation words present in the source, as a whole percentage (0–100). */
function longestMatchPercent(normalizedCitation: string, paddedSource: string): number {
  const words = normalizedCitation.split(" ").filter(Boolean).slice(0, MAX_ANALYSED_CITATION_WORDS);
  if (words.length === 0) return 0;
  // Sliding window: if words[start..end] occur in the source, so does every sub-run, so both ends only advance.
  let best = 0;
  let start = 0;
  for (let end = 0; end < words.length; end += 1) {
    while (start <= end && !paddedSource.includes(` ${words.slice(start, end + 1).join(" ")} `)) start += 1;
    best = Math.max(best, end - start + 1);
  }
  return Math.min(100, Math.max(0, Math.floor((best / words.length) * 100)));
}

function describeCitation(
  index: number,
  reason: ExcerptFailureReason,
  excerpt: string,
  sources: { exact: string; quotes: string; dashes: string; both: string; pageless: string; padded: string },
  generated: readonly string[],
): GroundingCitationEntry {
  const n = normalizeForExcerptCheck;
  const citation = n(excerpt);
  const hasText = citation.length > 0;
  const contains = (haystack: string, needle: string) => hasText && needle.length > 0 && haystack.includes(needle);
  const former = n(LIST_PROMPT_EXAMPLE_EXCERPT);
  const neutral = n(GROUNDING_NEUTRAL_EXAMPLE_EXCERPT);
  return Object.freeze({
    index,
    reason,
    quoteVariantMatch: contains(sources.quotes, n(foldQuotes(excerpt))),
    dashVariantMatch: contains(sources.dashes, n(foldDashes(excerpt))),
    quoteAndDashVariantMatch: contains(sources.both, n(foldDashes(foldQuotes(excerpt)))),
    pageMarkerRemovedMatch: contains(sources.pageless, citation),
    generatedContentMatch: hasText && generated.some((leaf) => leaf.includes(citation)),
    formerPromptExampleMatch: contains(citation, former),
    neutralPromptExampleMatch: contains(citation, neutral),
    containsEllipsis: ELLIPSIS.test(excerpt),
    longestMatchPercent: hasText ? longestMatchPercent(citation, sources.padded) : 0,
    wordCount: Math.min(citation.split(" ").filter(Boolean).length, MAX_CITATION_WORD_COUNT),
  });
}

/** Keeps a diagnostic under the size bound by dropping trailing entries. */
function bounded(diagnostics: GroundingCitationDiagnostics): GroundingCitationDiagnostics {
  let entries = diagnostics.entries.slice(0, MAX_CITATION_DIAGNOSTIC_ENTRIES);
  let truncated = diagnostics.truncated || entries.length < diagnostics.entries.length;
  const build = () => Object.freeze({ ...diagnostics, entries: Object.freeze(entries), truncated });
  let result = build();
  while (entries.length > 0 && JSON.stringify(result).length > MAX_CITATION_DIAGNOSTIC_JSON_LENGTH) {
    entries = entries.slice(0, -1);
    truncated = true;
    result = build();
  }
  return result;
}

/**
 * Describes each citation the exact-quote check rejected. `failures` is that check's own result and is
 * the only thing that selects which citations are described; nothing here decides acceptance. Returns
 * null when there is nothing to describe or the input is not usable.
 */
export function buildGroundingCitationDiagnostics(input: {
  excerpts: readonly (string | undefined)[];
  failures: readonly { index: number; reason: ExcerptFailureReason }[];
  sourceText: string;
  generatedContent: unknown;
}): GroundingCitationDiagnostics | null {
  const { excerpts, failures, sourceText, generatedContent } = input;
  if (!Array.isArray(excerpts) || !Array.isArray(failures) || failures.length === 0) return null;
  if (typeof sourceText !== "string" || sourceText.trim().length === 0) return null;

  const n = normalizeForExcerptCheck;
  const exact = n(sourceText);
  const sources = {
    exact,
    quotes: n(foldQuotes(sourceText)),
    dashes: n(foldDashes(sourceText)),
    both: n(foldDashes(foldQuotes(sourceText))),
    pageless: n(withoutPageMarkerLines(sourceText)),
    padded: ` ${exact} `,
  };
  const generated = generatedStrings(generatedContent).map(n);

  const entries: GroundingCitationEntry[] = [];
  for (const failure of failures.slice(0, MAX_CITATION_DIAGNOSTIC_ENTRIES)) {
    const index = boundedIndex(failure?.index);
    if (index === null || !isOneOf(failure.reason, EXCERPT_FAILURE_REASONS)) continue;
    const excerpt = excerpts[index];
    entries.push(describeCitation(index, failure.reason, typeof excerpt === "string" ? excerpt : "", sources, generated));
  }
  return bounded({
    version: GROUNDING_CITATION_DIAGNOSTICS_VERSION,
    failedCount: cappedInteger(failures.length, MAX_CITATION_FAILED_COUNT) ?? 0,
    entries,
    truncated: entries.length < failures.length,
  });
}

/**
 * The final gate before the diagnostic is stored: rebuilds it field by field from allowlists, so an
 * unexpected field or value can never reach the audit log. Returns null for anything malformed.
 */
export function sanitizeGroundingCitationDiagnostics(value: unknown): GroundingCitationDiagnostics | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!hasOnlyKeys(record, TOP_LEVEL_KEYS)) return null;
  if (record.version !== GROUNDING_CITATION_DIAGNOSTICS_VERSION) return null;
  const failedCount = cappedInteger(record.failedCount, MAX_CITATION_FAILED_COUNT);
  if (failedCount === null || typeof record.truncated !== "boolean" || !Array.isArray(record.entries)) return null;
  if (record.entries.length > MAX_CITATION_DIAGNOSTIC_ENTRIES) return null;

  const entries: GroundingCitationEntry[] = [];
  for (const item of record.entries as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (!hasOnlyKeys(entry, ENTRY_KEYS)) return null;
    const index = boundedIndex(entry.index);
    const percent = entry.longestMatchPercent;
    const wordCount = cappedInteger(entry.wordCount, MAX_CITATION_WORD_COUNT);
    if (index === null || !isOneOf(entry.reason, EXCERPT_FAILURE_REASONS) || wordCount === null) return null;
    if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 0 || percent > 100) return null;
    if (BOOLEAN_FIELDS.some((field) => typeof entry[field] !== "boolean")) return null;
    entries.push(Object.freeze({
      index,
      reason: entry.reason,
      quoteVariantMatch: entry.quoteVariantMatch as boolean,
      dashVariantMatch: entry.dashVariantMatch as boolean,
      quoteAndDashVariantMatch: entry.quoteAndDashVariantMatch as boolean,
      pageMarkerRemovedMatch: entry.pageMarkerRemovedMatch as boolean,
      generatedContentMatch: entry.generatedContentMatch as boolean,
      formerPromptExampleMatch: entry.formerPromptExampleMatch as boolean,
      neutralPromptExampleMatch: entry.neutralPromptExampleMatch as boolean,
      containsEllipsis: entry.containsEllipsis as boolean,
      longestMatchPercent: percent,
      wordCount,
    }));
  }
  return bounded({ version: GROUNDING_CITATION_DIAGNOSTICS_VERSION, failedCount, entries, truncated: record.truncated });
}
