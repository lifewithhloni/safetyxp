import { createHash } from "node:crypto";

/**
 * Pure, deterministic document structure inventory (Phase 8, Gate 2a).
 *
 * Input: the canonical extracted text of a policy document, its format, and optional structural
 * hints a future parser integration may supply. Output: a partition of the text into structural
 * elements, a section tree derived from the headings, and deterministic safety-content signals.
 *
 * This module does no parsing of PDF or DOCX bytes, no database, Storage or network access, and
 * keeps no state. The canonical text is the only source of truth: every element, section and
 * signal is a half-open UTF-16 range [start, end) of it, and its text is always
 * `text.slice(start, end)`, never a separate copy.
 *
 * Coverage invariant: the leaf elements (heading, paragraph, list_item, table_cell, separator), in
 * ordinal order, cover [0, text.length) exactly once, with no gaps and no overlaps. Whitespace
 * between content is an explicit `separator`. Containers (table, table_row) span exactly their
 * children. validateDocumentStructure checks all of this independently of the builder, and the
 * builder refuses to return a structure that does not pass it.
 *
 * Safety signals are detection aids only. They never mark a document, section or company as safe
 * or compliant, never change any training status and never replace human review.
 */

export const DOCUMENT_STRUCTURE_VERSION = 1;

export const DOCUMENT_STRUCTURE_LIMITS = {
  maxElements: 50_000,
  maxSections: 5_000,
  maxNestingDepth: 64,
  maxTableCells: 20_000,
  maxSignals: 20_000,
  /** Heading candidates (plain-text detection) are at most this many words, with no final punctuation. */
  maxHeadingWords: 12,
  maxHeadingCharacters: 120,
} as const;

export type DocumentFormat = "pdf" | "docx";

export type StructureElementType = "heading" | "paragraph" | "list_item" | "table" | "table_row" | "table_cell" | "separator";

export type DetectionMethod =
  | "docx_style"
  | "numbering_pattern"
  | "roman_numeral"
  | "lettered_clause"
  | "caps_line"
  | "title_case"
  | "plain_text"
  | "parser_hint"
  | "whitespace";

export type SafetySignalTerm =
  | "emergency"
  | "evacuation"
  | "fire"
  | "hazard"
  | "warning"
  | "danger"
  | "ppe"
  | "personal_protective_equipment"
  | "must_not"
  | "never"
  | "prohibited"
  | "mandatory"
  | "first_aid"
  | "incident_reporting";

export interface StructureElement {
  /** Position in pre-order (containers before their children); also the element's stable id. */
  ordinal: number;
  type: StructureElementType;
  /**
   * table_row → its table; table_cell and separators inside a table → their row or table (they lie
   * inside the parent's range). list_item → the list item one level up (list nesting; the parent
   * precedes the child and does not contain it). Otherwise null. Always smaller than `ordinal`.
   */
  parentOrdinal: number | null;
  start: number;
  end: number;
  /** heading: 1-based level, or null when unknown. list_item: 0-based nesting level. Otherwise null. */
  level: number | null;
  /** list_item only: numbered (true) or bulleted (false). */
  ordered: boolean | null;
  method: DetectionMethod;
  /** Safety-signal terms that occur inside this element (sorted, unique). */
  flags: SafetySignalTerm[];
  /** PDF only, from verified parser page spans. Null for DOCX and wherever no verified page applies. */
  pageStart: number | null;
  pageEnd: number | null;
}

export interface StructureSection {
  ordinal: number;
  parentOrdinal: number | null;
  /** The heading that opens the section; null for the preamble. */
  headingOrdinal: number | null;
  /** Heading ordinals from the outermost section down to this one. Heading text is derived, not stored. */
  headingOrdinals: number[];
  level: number | null;
  start: number;
  end: number;
  pageStart: number | null;
  pageEnd: number | null;
}

export interface SafetySignal {
  term: SafetySignalTerm;
  start: number;
  end: number;
  /** The leaf element containing the match. */
  elementOrdinal: number;
  /** The innermost section containing the match. */
  sectionOrdinal: number;
}

export interface DocumentStructure {
  structureVersion: typeof DOCUMENT_STRUCTURE_VERSION;
  format: DocumentFormat;
  extractionVersion: number | null;
  textLength: number;
  /** SHA-256 (hex) of the UTF-8 canonical text: binds the structure to exactly that text. */
  textSha256: string;
  elements: StructureElement[];
  sections: StructureSection[];
  signals: SafetySignal[];
  /** Hints that were rejected and therefore not used (the structure was built without them). */
  hintIssues: HintIssue[];
}

// ---------------------------------------------------------------------------------------------
// Parser hints (supplied by future PDF/DOCX integrations; none exists yet)
// ---------------------------------------------------------------------------------------------

export type BlockHint =
  /** DOCX Word heading style, e.g. "heading 2" → level 2. Not accepted for PDF (font-size detection is deferred). */
  | { kind: "heading"; start: number; end: number; level: number | null }
  | { kind: "paragraph"; start: number; end: number }
  | { kind: "list_item"; start: number; end: number; level: number; ordered: boolean }
  | { kind: "table"; rows: Array<{ cells: Array<{ start: number; end: number }> }> };

/** A verified PDF page and its span in the canonical text. Never derived from text markers. */
export interface PageSpanHint {
  page: number;
  start: number;
  end: number;
}

export interface StructureHints {
  /** Ordered, non-overlapping blocks. Text between them is classified by plain-text detection. */
  blocks?: BlockHint[];
  /** PDF only: every page 1..N in order (empty pages as zero-length spans). */
  pages?: PageSpanHint[];
}

export interface HintIssue {
  hint: "blocks" | "pages";
  code: string;
  message: string;
}

export interface BuildDocumentStructureInput {
  text: string;
  format: DocumentFormat;
  hints?: StructureHints;
  extractionVersion?: number | null;
}

export type DocumentStructureFailureCode =
  | "invalid_input"
  | "element_limit_exceeded"
  | "section_limit_exceeded"
  | "nesting_limit_exceeded"
  | "table_cell_limit_exceeded"
  | "signal_limit_exceeded"
  | "invalid_structure";

export type BuildDocumentStructureResult =
  | { ok: true; structure: DocumentStructure }
  | { ok: false; code: DocumentStructureFailureCode; message: string; errors?: string[] };

const fail = (code: DocumentStructureFailureCode, message: string, errors?: string[]): BuildDocumentStructureResult =>
  ({ ok: false, code, message, ...(errors ? { errors } : {}) });

// ---------------------------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------------------------

/** SHA-256 (hex) of the UTF-8 encoding of the canonical text. */
export function hashCanonicalText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** JSON with object keys sorted, so equal structures always serialize to the same bytes. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** SHA-256 (hex) of the canonical JSON of a structure: equal inputs give equal hashes. */
export function hashDocumentStructure(structure: DocumentStructure): string {
  return createHash("sha256").update(canonicalJson(structure), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------------------------
// Heading detection (plain text)
// ---------------------------------------------------------------------------------------------

const MINOR_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "into", "of", "on", "or", "the", "to", "with", "per", "via"]);
const ROMAN = /^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/;

type HeadingMatch = { method: DetectionMethod; level: number | null };

function isAllCaps(line: string) {
  const letters = line.replace(/[^\p{L}]/gu, "");
  return letters.length >= 2 && line === line.toUpperCase() && line !== line.toLowerCase();
}

function isTitleCase(words: string[]) {
  const alphaWords = words.filter((word) => /\p{L}/u.test(word));
  if (alphaWords.length < 2 || !/^\p{Lu}/u.test(alphaWords[0])) return false;
  let capitalised = 0;
  for (const word of alphaWords) {
    if (/^\p{Lu}/u.test(word)) capitalised += 1;
    else if (!MINOR_WORDS.has(word.toLowerCase())) return false;
  }
  return capitalised >= 2;
}

/**
 * Conservative heading test for one line. `previous` is the preceding non-blank line of the same
 * block (null at a block start): an unnumbered candidate that follows an unfinished line is treated
 * as a wrapped continuation, not a heading.
 */
export function detectHeadingLine(line: string, previous: string | null): HeadingMatch | null {
  const text = line.trim();
  if (!text || text.length > DOCUMENT_STRUCTURE_LIMITS.maxHeadingCharacters) return null;
  if (/[.;:,!?]$/u.test(text)) return null;
  const words = text.split(/\s+/u);
  if (words.length > DOCUMENT_STRUCTURE_LIMITS.maxHeadingWords || !/\p{L}/u.test(text)) return null;

  const numbered = /^(\d{1,3}(?:\.\d{1,3}){0,7})\.?\s+(\S.*)$/u.exec(text);
  if (numbered && /^\p{L}/u.test(numbered[2])) {
    const level = numbered[1].split(".").length;
    return level <= DOCUMENT_STRUCTURE_LIMITS.maxNestingDepth ? { method: "numbering_pattern", level } : null;
  }

  const roman = /^([IVXLCDM]{1,8})[.)]\s+(\S.*)$/u.exec(text);
  // A single letter other than "I" is read as a lettered clause ("C. Scope"), not as a numeral.
  if (roman && (roman[1].length > 1 || roman[1] === "I") && ROMAN.test(roman[1]) && /^\p{Lu}/u.test(roman[2])) {
    return { method: "roman_numeral", level: null };
  }

  const lettered = /^(?:\(([a-z])\)|([a-z])\)|([A-Z])\.)\s+(\S.*)$/u.exec(text);
  if (lettered && /^\p{L}/u.test(lettered[4])) return { method: "lettered_clause", level: null };

  const continuation = previous !== null && !/[.;:!?]$/u.test(previous.trim());
  if (continuation) return null;
  if (isAllCaps(text)) return { method: "caps_line", level: null };
  if (isTitleCase(words)) return { method: "title_case", level: null };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Safety signals
// ---------------------------------------------------------------------------------------------

const SIGNAL_PATTERNS: ReadonlyArray<{ term: SafetySignalTerm; pattern: string }> = [
  { term: "personal_protective_equipment", pattern: "personal\\s+protective\\s+equipment" },
  { term: "incident_reporting", pattern: "incident\\s+report(?:s|ing|ed)?|report(?:ing)?\\s+(?:an?\\s+|all\\s+)?incidents?" },
  { term: "first_aid", pattern: "first[\\s-]+aid" },
  { term: "must_not", pattern: "must\\s+not|mustn['’]t" },
  { term: "emergency", pattern: "emergenc(?:y|ies)" },
  { term: "evacuation", pattern: "evacuat(?:ions?|e|ed|es|ing)" },
  { term: "fire", pattern: "fires?" },
  { term: "hazard", pattern: "hazard(?:s|ous)?" },
  { term: "warning", pattern: "warnings?" },
  { term: "danger", pattern: "danger(?:s|ous)?" },
  { term: "ppe", pattern: "ppe" },
  { term: "never", pattern: "never" },
  { term: "prohibited", pattern: "prohibit(?:ed|s|ion)?" },
  { term: "mandatory", pattern: "mandatory" },
];

/** The configured signal terms, in matching priority order. */
export const SAFETY_SIGNAL_TERMS: readonly SafetySignalTerm[] = SIGNAL_PATTERNS.map((entry) => entry.term);

// Whole words only: not preceded or followed by a letter or digit ("fire" never matches "fired").
const BOUNDED = (pattern: string) => `(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`;
const SIGNAL_REGEX_SOURCE = BOUNDED(SIGNAL_PATTERNS.map((entry) => `(?<${entry.term}>${entry.pattern})`).join("|"));
const SINGLE_SIGNAL = new Map(SIGNAL_PATTERNS.map((entry) => [entry.term, new RegExp(`^${BOUNDED(entry.pattern)}$`, "iu")]));

/** Every safety-signal match in `text`, in order. Pure; no limits applied. */
export function findSafetySignals(text: string): Array<{ term: SafetySignalTerm; start: number; end: number }> {
  const regex = new RegExp(SIGNAL_REGEX_SOURCE, "giu");
  const out: Array<{ term: SafetySignalTerm; start: number; end: number }> = [];
  for (const match of text.matchAll(regex)) {
    const groups = match.groups ?? {};
    const term = SIGNAL_PATTERNS.find((entry) => groups[entry.term] !== undefined)?.term;
    if (term && match.index !== undefined) out.push({ term, start: match.index, end: match.index + match[0].length });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------------------------

const isWhitespaceOnly = (text: string, start: number, end: number) => /^\s*$/u.test(text.slice(start, end));

function trimRange(text: string, start: number, end: number): [number, number] {
  while (start < end && /\s/u.test(text[start])) start += 1;
  while (end > start && /\s/u.test(text[end - 1])) end -= 1;
  return [start, end];
}

type Leaf = Omit<StructureElement, "ordinal" | "flags" | "pageStart" | "pageEnd" | "parentOrdinal"> & {
  /** Index into `containers` for table cells and in-table separators; resolved to ordinals later. */
  container?: { table: number; row: number | null };
};

/** Plain-text classification of [from, to): headings line by line, other lines grouped into paragraphs. */
function plainTextLeaves(text: string, from: number, to: number): Leaf[] {
  const leaves: Leaf[] = [];
  let paragraph: [number, number] | null = null;
  let previousLine: string | null = null;
  const flush = () => {
    if (paragraph) leaves.push({ type: "paragraph", start: paragraph[0], end: paragraph[1], level: null, ordered: null, method: "plain_text" });
    paragraph = null;
  };
  let lineStart = from;
  while (lineStart <= to) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 || newline >= to ? to : newline;
    const [contentStart, contentEnd] = trimRange(text, lineStart, lineEnd);
    if (contentStart === contentEnd) {
      flush();
      previousLine = null;
    } else {
      const line = text.slice(contentStart, contentEnd);
      const heading = detectHeadingLine(line, previousLine);
      if (heading) {
        flush();
        leaves.push({ type: "heading", start: contentStart, end: contentEnd, level: heading.level, ordered: null, method: heading.method });
      } else if (paragraph) {
        paragraph[1] = contentEnd;
      } else {
        paragraph = [contentStart, contentEnd];
      }
      previousLine = line;
    }
    if (lineEnd >= to) break;
    lineStart = lineEnd + 1;
  }
  flush();
  return leaves;
}

function validateBlockHints(text: string, format: DocumentFormat, blocks: BlockHint[]): string | null {
  let cursor = 0;
  // Deepest list level open in the current run of list items (-1: no run). A run ends at any other
  // block, a table, or non-whitespace text between two list items.
  let listDepth = -1;
  for (const [index, block] of blocks.entries()) {
    const label = `blocks[${index}]`;
    if (typeof block !== "object" || block === null) return `${label} is not an object.`;
    if (block.kind === "list_item" && Number.isInteger(block.start) && block.start >= cursor && !isWhitespaceOnly(text, cursor, block.start)) listDepth = -1;
    if (block.kind === "list_item" && Number.isInteger(block.level)) {
      if (block.level > listDepth + 1) return `${label} is nested at level ${block.level} without a list item at level ${block.level - 1} before it.`;
      listDepth = block.level;
    } else {
      listDepth = -1;
    }
    if (block.kind === "table") {
      if (!Array.isArray(block.rows) || block.rows.length === 0) return `${label} has no rows.`;
      for (const [r, row] of block.rows.entries()) {
        if (!Array.isArray(row?.cells) || row.cells.length === 0) return `${label}.rows[${r}] has no cells.`;
        for (const [c, cell] of row.cells.entries()) {
          if (!Number.isInteger(cell?.start) || !Number.isInteger(cell?.end) || cell.start < cursor || cell.end < cell.start || cell.end > text.length) {
            return `${label}.rows[${r}].cells[${c}] has an invalid or overlapping range.`;
          }
          // Containers must be contiguous: anything between two cells may only be whitespace.
          if (cell.start > cursor && (r > 0 || c > 0) && !isWhitespaceOnly(text, cursor, cell.start)) {
            return `${label}.rows[${r}].cells[${c}] leaves non-whitespace text between cells.`;
          }
          cursor = cell.end;
        }
      }
      continue;
    }
    if (block.kind !== "heading" && block.kind !== "paragraph" && block.kind !== "list_item") {
      return `${label} has an unsupported kind.`;
    }
    if (block.kind === "heading" && format !== "docx") return `${label}: heading hints are only accepted for DOCX.`;
    if (!Number.isInteger(block.start) || !Number.isInteger(block.end) || block.start < cursor || block.end <= block.start || block.end > text.length) {
      return `${label} has an invalid or overlapping range.`;
    }
    if (isWhitespaceOnly(text, block.start, block.end)) return `${label} contains no text.`;
    if (block.kind === "heading" && block.level !== null && (!Number.isInteger(block.level) || block.level < 1)) return `${label} has an invalid level.`;
    if (block.kind === "list_item" && (!Number.isInteger(block.level) || block.level < 0 || typeof block.ordered !== "boolean")) {
      return `${label} has an invalid list level or type.`;
    }
    cursor = block.end;
  }
  return null;
}

function validatePageHints(text: string, format: DocumentFormat, pages: PageSpanHint[]): string | null {
  if (format !== "pdf") return "Page spans are only accepted for PDF; DOCX has no reliable pages.";
  let cursor = 0;
  for (const [index, page] of pages.entries()) {
    if (page?.page !== index + 1) return `pages[${index}] must be page ${index + 1}.`;
    if (!Number.isInteger(page.start) || !Number.isInteger(page.end) || page.start < cursor || page.end < page.start || page.end > text.length) {
      return `pages[${index}] has an invalid or overlapping range.`;
    }
    if (!isWhitespaceOnly(text, cursor, page.start)) return `pages[${index}] leaves text before it outside every page.`;
    cursor = page.end;
  }
  if (!isWhitespaceOnly(text, cursor, text.length)) return "Text after the last page lies outside every page.";
  return null;
}

/**
 * Builds the structure of `text`. Never throws for bad input or limits: returns a structured
 * failure instead, and never truncates text, elements or signals to fit a limit.
 */
export function buildDocumentStructure(input: BuildDocumentStructureInput): BuildDocumentStructureResult {
  const { text, format } = input;
  if (typeof text !== "string") return fail("invalid_input", "text must be a string.");
  if (format !== "pdf" && format !== "docx") return fail("invalid_input", "format must be \"pdf\" or \"docx\".");
  const extractionVersion = input.extractionVersion ?? null;
  if (extractionVersion !== null && (!Number.isInteger(extractionVersion) || extractionVersion < 1)) {
    return fail("invalid_input", "extractionVersion must be a positive integer or null.");
  }
  const limits = DOCUMENT_STRUCTURE_LIMITS;
  const hintIssues: HintIssue[] = [];

  // 1. Validate hints; invalid hints are not used, and the reason is reported.
  let blocks = input.hints?.blocks ?? null;
  if (blocks !== null) {
    const problem = Array.isArray(blocks) ? validateBlockHints(text, format, blocks) : "blocks must be an array.";
    if (problem) {
      hintIssues.push({ hint: "blocks", code: "invalid_block_hints", message: problem });
      blocks = null;
    }
  }
  let pages = input.hints?.pages ?? null;
  if (pages !== null) {
    const problem = Array.isArray(pages) ? validatePageHints(text, format, pages) : "pages must be an array.";
    if (problem) {
      hintIssues.push({ hint: "pages", code: "invalid_page_hints", message: problem });
      pages = null;
    }
  }

  // 2. Leaves from hints, with plain-text classification of any uncovered text.
  const leaves: Leaf[] = [];
  let tableCount = 0;
  let tableCells = 0;
  let cursor = 0;
  const coverGap = (to: number) => {
    if (to > cursor && !isWhitespaceOnly(text, cursor, to)) leaves.push(...plainTextLeaves(text, cursor, to));
    cursor = to;
  };
  for (const block of blocks ?? []) {
    if (block.kind === "table") {
      const tableIndex = tableCount++;
      coverGap(block.rows[0].cells[0].start);
      for (const [r, row] of block.rows.entries()) {
        for (const cell of row.cells) {
          tableCells += 1;
          if (tableCells > limits.maxTableCells) return fail("table_cell_limit_exceeded", `More than ${limits.maxTableCells} table cells.`);
          // A whitespace-only cell is kept as an empty (zero-length) cell; its whitespace becomes a separator.
          const [s, e] = trimRange(text, cell.start, cell.end);
          leaves.push({ type: "table_cell", start: s, end: e, level: null, ordered: null, method: "parser_hint", container: { table: tableIndex, row: r } });
        }
      }
      cursor = block.rows.at(-1)!.cells.at(-1)!.end;
      continue;
    }
    coverGap(block.start);
    const [s, e] = trimRange(text, block.start, block.end);
    if (block.kind === "heading") {
      if (block.level !== null && block.level > limits.maxNestingDepth) return fail("nesting_limit_exceeded", `A heading is nested deeper than ${limits.maxNestingDepth} levels.`);
      leaves.push({ type: "heading", start: s, end: e, level: block.level, ordered: null, method: "docx_style" });
    } else if (block.kind === "list_item") {
      if (block.level >= limits.maxNestingDepth) return fail("nesting_limit_exceeded", `A list is nested deeper than ${limits.maxNestingDepth} levels.`);
      leaves.push({ type: "list_item", start: s, end: e, level: block.level, ordered: block.ordered, method: "parser_hint" });
    } else {
      leaves.push({ type: "paragraph", start: s, end: e, level: null, ordered: null, method: "parser_hint" });
    }
    cursor = block.end;
  }
  coverGap(text.length);
  // Stable sort: equal positions (e.g. consecutive empty cells) keep their hint order.
  leaves.sort((a, b) => a.start - b.start || a.end - b.end);

  // 3. Separators fill every gap (whitespace only, by construction). A gap between two cells of the
  //    same row belongs to that row; between rows of the same table, to the table.
  const partition: Leaf[] = [];
  let position = 0;
  for (const leaf of leaves) {
    if (leaf.start > position) {
      const previous = partition.at(-1)?.container;
      const next = leaf.container;
      const container = previous && next && previous.table === next.table
        ? { table: next.table, row: previous.row === next.row ? next.row : null }
        : undefined;
      partition.push({ type: "separator", start: position, end: leaf.start, level: null, ordered: null, method: "whitespace", ...(container ? { container } : {}) });
    }
    partition.push(leaf);
    position = leaf.end;
  }
  if (position < text.length) partition.push({ type: "separator", start: position, end: text.length, level: null, ordered: null, method: "whitespace" });

  // 4. Elements in pre-order: each table, then each row followed by its cells and separators.
  const elements: StructureElement[] = [];
  const add = (element: Omit<StructureElement, "ordinal" | "flags" | "pageStart" | "pageEnd">) => {
    const full: StructureElement = { ...element, ordinal: elements.length, flags: [], pageStart: null, pageEnd: null };
    elements.push(full);
    return full;
  };
  let lastListItems: number[] = [];
  let index = 0;
  while (index < partition.length) {
    const leaf = partition[index];
    if (leaf.container) {
      const tableIndex = leaf.container.table;
      const table = add({ type: "table", parentOrdinal: null, start: leaf.start, end: leaf.end, level: null, ordered: null, method: "parser_hint" });
      let row: StructureElement | null = null;
      let rowIndex: number | null = null;
      while (index < partition.length && partition[index].container?.table === tableIndex) {
        const item = partition[index];
        const itemRow = item.container!.row;
        if (item.type === "table_cell" && itemRow !== rowIndex) {
          row = add({ type: "table_row", parentOrdinal: table.ordinal, start: item.start, end: item.end, level: null, ordered: null, method: "parser_hint" });
          rowIndex = itemRow;
        }
        const parent = itemRow === null || row === null ? table.ordinal : row.ordinal;
        const added = add({ type: item.type, parentOrdinal: parent, start: item.start, end: item.end, level: null, ordered: null, method: item.method });
        if (row && parent === row.ordinal) row.end = added.end;
        table.end = added.end;
        index += 1;
        if (elements.length > limits.maxElements) return fail("element_limit_exceeded", `More than ${limits.maxElements} structural elements.`);
      }
      lastListItems = [];
      continue;
    }
    if (leaf.type === "list_item") {
      const level = leaf.level ?? 0;
      // validateBlockHints guarantees an item one level up exists in the same list run.
      const parentOrdinal = level === 0 ? null : lastListItems[level - 1] ?? null;
      const added = add({ type: "list_item", parentOrdinal, start: leaf.start, end: leaf.end, level, ordered: leaf.ordered, method: leaf.method });
      lastListItems = lastListItems.slice(0, level);
      lastListItems[level] = added.ordinal;
    } else {
      if (leaf.type !== "separator") lastListItems = [];
      add({ type: leaf.type, parentOrdinal: null, start: leaf.start, end: leaf.end, level: leaf.level, ordered: leaf.ordered, method: leaf.method });
    }
    index += 1;
    if (elements.length > limits.maxElements) return fail("element_limit_exceeded", `More than ${limits.maxElements} structural elements.`);
  }

  // 5. Sections from headings.
  const sections: StructureSection[] = [];
  const headings = elements.filter((element) => element.type === "heading");
  if (text.length > 0 && (headings.length === 0 || headings[0].start > 0)) {
    sections.push({ ordinal: 0, parentOrdinal: null, headingOrdinal: null, headingOrdinals: [], level: null, start: 0, end: headings[0]?.start ?? text.length, pageStart: null, pageEnd: null });
  }
  const open: StructureSection[] = [];
  for (const heading of headings) {
    // Unknown-level headings are not placed in an invented hierarchy: they close every open section
    // and are always top level. A known-level heading nests only under known, lower levels.
    if (heading.level === null) {
      while (open.length) open.pop()!.end = heading.start;
    } else {
      while (open.length && (open.at(-1)!.level === null || open.at(-1)!.level! >= heading.level)) open.pop()!.end = heading.start;
    }
    const parent = open.at(-1) ?? null;
    if (sections.length >= limits.maxSections) return fail("section_limit_exceeded", `More than ${limits.maxSections} sections.`);
    const section: StructureSection = {
      ordinal: sections.length, parentOrdinal: parent?.ordinal ?? null, headingOrdinal: heading.ordinal,
      headingOrdinals: [...(parent?.headingOrdinals ?? []), heading.ordinal], level: heading.level,
      start: heading.start, end: text.length, pageStart: null, pageEnd: null,
    };
    sections.push(section);
    open.push(section);
    if (open.length > limits.maxNestingDepth) return fail("nesting_limit_exceeded", `Sections are nested deeper than ${limits.maxNestingDepth} levels.`);
  }

  // 6. Verified PDF pages, only from accepted page spans (binary search over sorted spans).
  if (pages) {
    const spans = pages.filter((page) => page.end > page.start);
    const pageAt = (offset: number) => {
      let low = 0;
      let high = spans.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (offset < spans[mid].start) high = mid - 1;
        else if (offset >= spans[mid].end) low = mid + 1;
        else return spans[mid].page;
      }
      return null;
    };
    for (const item of [...elements, ...sections]) {
      if (item.end <= item.start) continue;
      item.pageStart = pageAt(item.start);
      item.pageEnd = pageAt(item.end - 1);
    }
  }

  // 7. Safety signals, attached to the containing leaf and the innermost section.
  const leafElements = elements.filter((element) => LEAF_TYPES.has(element.type));
  const signals: SafetySignal[] = [];
  let leafIndex = 0;
  for (const match of findSafetySignals(text)) {
    while (leafIndex < leafElements.length && leafElements[leafIndex].end <= match.start) leafIndex += 1;
    const leaf = leafElements[leafIndex];
    // A match spanning two leaves (e.g. "first" and "aid" in different paragraphs) is not attributed.
    if (!leaf || leaf.start > match.start || match.end > leaf.end) continue;
    const section = innermostSection(sections, match.start);
    if (!section) continue;
    if (signals.length >= limits.maxSignals) return fail("signal_limit_exceeded", `More than ${limits.maxSignals} safety-signal matches.`);
    signals.push({ term: match.term, start: match.start, end: match.end, elementOrdinal: leaf.ordinal, sectionOrdinal: section.ordinal });
    if (!leaf.flags.includes(match.term)) leaf.flags.push(match.term);
  }
  for (const element of elements) element.flags.sort();

  const structure: DocumentStructure = {
    structureVersion: DOCUMENT_STRUCTURE_VERSION,
    format,
    extractionVersion,
    textLength: text.length,
    textSha256: hashCanonicalText(text),
    elements,
    sections,
    signals,
    hintIssues,
  };

  // 8. The builder does not vouch for itself.
  const validation = validateDocumentStructure(text, structure);
  if (!validation.valid) return fail("invalid_structure", "The built structure failed validation.", validation.errors);
  return { ok: true, structure };
}

/** The deepest section containing `offset`: the last section starting at or before it, then up to a container. */
function innermostSection(sections: StructureSection[], offset: number): StructureSection | null {
  let low = 0;
  let high = sections.length - 1;
  let candidate = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (sections[mid].start <= offset) {
      candidate = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  let section: StructureSection | null = candidate >= 0 ? sections[candidate] : null;
  while (section && !(section.start <= offset && offset < section.end)) {
    section = section.parentOrdinal === null ? null : sections[section.parentOrdinal];
  }
  return section;
}

// ---------------------------------------------------------------------------------------------
// Independent validation
// ---------------------------------------------------------------------------------------------

const LEAF_TYPES = new Set<StructureElementType>(["heading", "paragraph", "list_item", "table_cell", "separator"]);
const ELEMENT_TYPES = new Set<StructureElementType>([...LEAF_TYPES, "table", "table_row"]);

/**
 * Checks a structure against `text` without trusting how it was built: exact coverage, ranges,
 * parent links, containers, sections, pages, signals and the text hash.
 */
export function validateDocumentStructure(text: string, structure: DocumentStructure): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const push = (message: string) => {
    if (errors.length < 50) errors.push(message);
  };
  if (structure.textLength !== text.length) push("textLength does not match the text.");
  if (structure.textSha256 !== hashCanonicalText(text)) push("textSha256 does not match the text (structure belongs to different text).");
  const { elements, sections, signals } = structure;
  const limits = DOCUMENT_STRUCTURE_LIMITS;
  if (elements.length > limits.maxElements) push("Too many elements.");
  if (sections.length > limits.maxSections) push("Too many sections.");
  if (signals.length > limits.maxSignals) push("Too many signals.");

  // Elements: ordinals, types, ranges, parents (acyclic because a parent always precedes its child).
  elements.forEach((element, i) => {
    const label = `element ${i}`;
    if (element.ordinal !== i) push(`${label} has ordinal ${element.ordinal}.`);
    if (!ELEMENT_TYPES.has(element.type)) push(`${label} has unknown type.`);
    if (!Number.isInteger(element.start) || !Number.isInteger(element.end) || element.start < 0 || element.end < element.start || element.end > text.length) {
      push(`${label} has an invalid range.`);
    }
    if (element.parentOrdinal !== null && (!Number.isInteger(element.parentOrdinal) || element.parentOrdinal < 0 || element.parentOrdinal >= i)) {
      push(`${label} has an invalid parent.`);
    }
    if (structure.format === "docx" && (element.pageStart !== null || element.pageEnd !== null)) push(`${label} has a page in a DOCX structure.`);
  });
  if (errors.length) return { valid: false, errors };

  // Leaf partition: contiguous, complete, non-overlapping.
  let position = 0;
  for (const element of elements) {
    if (!LEAF_TYPES.has(element.type)) continue;
    if (element.start !== position) push(`element ${element.ordinal} starts at ${element.start}, expected ${position} (gap or overlap).`);
    position = element.end;
    const isEmpty = element.start === element.end;
    if (element.type === "separator") {
      if (isEmpty || !isWhitespaceOnly(text, element.start, element.end)) push(`separator ${element.ordinal} is empty or holds text.`);
    } else if (element.type === "table_cell") {
      if (!isEmpty && (/\s/u.test(text[element.start]) || /\s/u.test(text[element.end - 1]))) push(`cell ${element.ordinal} is not trimmed.`);
    } else if (isEmpty || /\s/u.test(text[element.start]) || /\s/u.test(text[element.end - 1])) {
      push(`element ${element.ordinal} is empty or not trimmed.`);
    }
  }
  if (position !== text.length) push(`leaf elements end at ${position}, text length is ${text.length} (text not covered).`);

  // Parents by type; containers span exactly their contiguous children.
  const children = new Map<number, StructureElement[]>();
  for (const element of elements) {
    if (element.parentOrdinal !== null) children.set(element.parentOrdinal, [...(children.get(element.parentOrdinal) ?? []), element]);
    const parent = element.parentOrdinal === null ? null : elements[element.parentOrdinal];
    switch (element.type) {
      case "table":
      case "heading":
      case "paragraph":
        if (parent) push(`element ${element.ordinal} (${element.type}) must not have a parent.`);
        break;
      case "table_row":
        if (parent?.type !== "table") push(`row ${element.ordinal} is not inside a table.`);
        break;
      case "table_cell":
        if (parent?.type !== "table_row") push(`cell ${element.ordinal} is not inside a row.`);
        break;
      case "separator":
        if (parent && parent.type !== "table" && parent.type !== "table_row") push(`separator ${element.ordinal} has an invalid parent.`);
        break;
      case "list_item":
        if (element.level === null || !Number.isInteger(element.level) || element.level < 0 || element.level >= limits.maxNestingDepth) push(`list item ${element.ordinal} has an invalid level.`);
        if (typeof element.ordered !== "boolean") push(`list item ${element.ordinal} has no list type.`);
        if (parent && (parent.type !== "list_item" || parent.level !== (element.level ?? 0) - 1)) push(`list item ${element.ordinal} has an invalid parent.`);
        if (!parent && element.level !== 0) push(`list item ${element.ordinal} is nested without a parent.`);
        break;
    }
    if (element.type === "heading" && element.level !== null && (!Number.isInteger(element.level) || element.level < 1 || element.level > limits.maxNestingDepth)) {
      push(`heading ${element.ordinal} has an invalid level.`);
    }
  }
  for (const container of elements.filter((element) => element.type === "table" || element.type === "table_row")) {
    const kids = (children.get(container.ordinal) ?? []).sort((a, b) => a.ordinal - b.ordinal);
    if (kids.length === 0) {
      push(`${container.type} ${container.ordinal} has no children.`);
      continue;
    }
    if (kids[0].start !== container.start || kids.at(-1)!.end !== container.end) push(`${container.type} ${container.ordinal} does not span exactly its children.`);
    for (let k = 1; k < kids.length; k++) if (kids[k].start !== kids[k - 1].end) push(`${container.type} ${container.ordinal} has non-contiguous children.`);
  }

  // Sections: top level covers the text; children lie inside their parent; heading links are real.
  const topLevel = sections.filter((section) => section.parentOrdinal === null);
  let sectionPosition = 0;
  for (const section of topLevel) {
    if (section.start !== sectionPosition) push(`section ${section.ordinal} starts at ${section.start}, expected ${sectionPosition}.`);
    sectionPosition = section.end;
  }
  if (text.length > 0 && sectionPosition !== text.length) push("Top-level sections do not cover the text.");
  if (text.length === 0 && sections.length > 0) push("An empty text has sections.");
  sections.forEach((section, i) => {
    if (section.ordinal !== i) push(`section ${i} has ordinal ${section.ordinal}.`);
    if (section.end < section.start) push(`section ${i} has an invalid range.`);
    if (section.headingOrdinal !== null) {
      const heading = elements[section.headingOrdinal];
      if (heading?.type !== "heading" || heading.start !== section.start) push(`section ${i} does not start at its heading.`);
    } else if (section.start !== 0 || section.parentOrdinal !== null) push(`preamble ${i} is not at the start.`);
    if (section.parentOrdinal !== null) {
      const parent = sections[section.parentOrdinal];
      if (!parent || section.parentOrdinal >= i || section.start < parent.start || section.end > parent.end) push(`section ${i} is not inside its parent.`);
    }
  });

  // Signals: inside their leaf and section, ordered, and the text really is that term.
  let lastSignal = -1;
  for (const [i, signal] of signals.entries()) {
    const element = elements[signal.elementOrdinal];
    const section = sections[signal.sectionOrdinal];
    if (signal.start < lastSignal) push(`signal ${i} is out of order.`);
    lastSignal = signal.start;
    if (!element || !LEAF_TYPES.has(element.type) || signal.start < element.start || signal.end > element.end) push(`signal ${i} is not inside its element.`);
    if (!section || signal.start < section.start || signal.start >= section.end) push(`signal ${i} is not inside its section.`);
    if (!SINGLE_SIGNAL.get(signal.term)?.test(text.slice(signal.start, signal.end))) push(`signal ${i} does not match the text for "${signal.term}".`);
  }

  return { valid: errors.length === 0, errors };
}
