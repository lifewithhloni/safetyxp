import {
  buildDocumentStructure,
  hashCanonicalText,
  validateDocumentStructure,
  type BlockHint,
  type DocumentFormat,
  type DocumentStructure,
  type PageSpanHint,
} from "@/services/ai/document-structure.service";

/**
 * Extraction version 2 (Phase 8, Gate 2b): canonical text plus verified structure.
 *
 * Version 1 (documents extracted before this change, left untouched) is pdf-parse's joined text
 * with its "-- n of N --" page markers, or mammoth's raw text, which glued text across explicit
 * line breaks. Version 2 builds the canonical text itself from parser data:
 *   PDF:  each verified page normalized on its own, non-empty pages joined by "\n\n", no markers;
 *         every page 1..N gets an exact span (empty pages: zero-length).
 *   DOCX: mammoth's document model walked block by block; explicit breaks become "\n"; headings
 *         (Word heading styles), list items (level, ordered) and table rows/cells become G2a hints.
 * The text is the source of truth: page spans and hints are offsets into exactly this string.
 *
 * Nothing here parses bytes, touches the database or Storage, or makes network calls.
 */

export const EXTRACTION_VERSION = 2;

/**
 * Installed parser versions (pdf-parse does not export its version, and its package.json is not
 * exported either). A test compares these with node_modules so they cannot drift silently.
 */
export const PARSER_VERSIONS = {
  pdf: { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" },
  docx: { mammoth: "1.12.1" },
} as const;

/** The existing text normalization contract (unchanged from version 1). */
export function normalizeExtractedText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const BLOCK_SEPARATOR = "\n\n";

export class CanonicalTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalTextError";
  }
}

// ---------------------------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------------------------

/**
 * Canonical PDF text from pdf-parse's per-page text. `pages` must be exactly pages 1..N in order
 * (N = the independently verified page count). Text that merely looks like a page marker is
 * document text and is kept; page numbers come only from the page objects.
 */
export function buildPdfCanonicalText(
  pages: ReadonlyArray<{ num: number; text: string }>,
  verifiedPageCount: number,
): { text: string; pageSpans: PageSpanHint[] } {
  if (pages.length !== verifiedPageCount) throw new CanonicalTextError("PDF page text does not cover every verified page.");
  let text = "";
  const pageSpans: PageSpanHint[] = [];
  pages.forEach((page, index) => {
    if (page.num !== index + 1 || typeof page.text !== "string") throw new CanonicalTextError("PDF page text is not in verified page order.");
    const pageText = normalizeExtractedText(page.text);
    if (pageText.length === 0) {
      // An empty page keeps its place as a zero-length span at the current end of the text.
      pageSpans.push({ page: page.num, start: text.length, end: text.length });
      return;
    }
    if (text.length > 0) text += BLOCK_SEPARATOR;
    const start = text.length;
    text += pageText;
    pageSpans.push({ page: page.num, start, end: text.length });
  });
  return { text, pageSpans };
}

// ---------------------------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------------------------

/** The subset of mammoth's document model (lib/documents.js) that version 2 reads. */
export type MammothNode = {
  type: string;
  children?: MammothNode[];
  value?: string;
  styleName?: string | null;
  numbering?: { level: string | number; isOrdered: boolean } | null;
  breakType?: string;
};

/** Inline text of a paragraph: text, tabs, and explicit breaks as "\n" (the version 1 gluing fix). */
function inlineText(node: MammothNode): string {
  switch (node.type) {
    case "text":
      return node.value ?? "";
    case "tab":
      return "\t";
    case "break":
      return "\n";
    // Not text: images (alt text was never extracted), note/comment markers, bookmarks, checkboxes.
    case "image":
    case "noteReference":
    case "commentReference":
    case "bookmarkStart":
    case "checkbox":
      return "";
    // A paragraph nested inside inline content (e.g. a VML text box in a w:object run) keeps its own
    // paragraph boundaries, as version 1's raw text did, instead of being glued to its neighbours.
    case "paragraph":
      return `${BLOCK_SEPARATOR}${(node.children ?? []).map(inlineText).join("")}${BLOCK_SEPARATOR}`;
    default:
      return (node.children ?? []).map(inlineText).join("");
  }
}

/** A table cell's text: its paragraphs (and any nested table's cells, flattened) joined by "\n\n". */
function cellText(cell: MammothNode): string {
  const parts: string[] = [];
  const visit = (node: MammothNode) => {
    if (node.type === "paragraph") {
      const text = normalizeExtractedText(inlineText(node));
      if (text) parts.push(text);
    } else {
      for (const child of node.children ?? []) visit(child);
    }
  };
  for (const child of cell.children ?? []) visit(child);
  return parts.join(BLOCK_SEPARATOR);
}

const HEADING_STYLE = /^heading\s+(\d{1,2})$/i;

/**
 * Canonical DOCX text and G2a block hints from mammoth's document model. Empty paragraphs add
 * nothing; empty table cells become zero-length cells; no page information exists or is invented.
 *
 * List levels are G2a nesting levels (each item's parent is the item one level up in the same
 * run), not Word's raw ilvl: an item is never placed deeper than one level below the item before it
 * in the run. A run starts afresh after any non-list block, exactly as G2a's hint validator counts
 * runs, so a list that starts at ilvl 1, or continues after an unnumbered paragraph, is still
 * accepted instead of making G2a discard every heading, list and table hint of the document.
 */
export function buildDocxCanonicalText(document: MammothNode): { text: string; blocks: BlockHint[] } {
  let text = "";
  const blocks: BlockHint[] = [];
  const append = (value: string) => {
    if (text.length > 0) text += BLOCK_SEPARATOR;
    const start = text.length;
    text += value;
    return { start, end: text.length };
  };
  // Deepest nesting level in the current run of list items (-1: no run).
  let listDepth = -1;

  for (const child of document.children ?? []) {
    if (child.type === "paragraph") {
      const value = normalizeExtractedText(inlineText(child));
      if (!value) continue;
      const range = append(value);
      const heading = child.styleName ? HEADING_STYLE.exec(child.styleName.trim()) : null;
      const level = child.numbering ? Number(child.numbering.level) : NaN;
      if (heading) {
        blocks.push({ kind: "heading", ...range, level: Number(heading[1]) });
        listDepth = -1;
      } else if (child.numbering && Number.isInteger(level) && level >= 0) {
        const nesting = Math.min(level, listDepth + 1);
        blocks.push({ kind: "list_item", ...range, level: nesting, ordered: Boolean(child.numbering.isOrdered) });
        listDepth = nesting;
      } else {
        blocks.push({ kind: "paragraph", ...range });
        listDepth = -1;
      }
    } else if (child.type === "table") {
      listDepth = -1;
      const rows: Array<{ cells: Array<{ start: number; end: number }> }> = [];
      for (const row of child.children ?? []) {
        if (row.type !== "tableRow") continue;
        const cells: Array<{ start: number; end: number }> = [];
        for (const cell of row.children ?? []) {
          if (cell.type !== "tableCell") continue;
          const value = cellText(cell);
          cells.push(value ? append(value) : { start: text.length, end: text.length });
        }
        if (cells.length > 0) rows.push({ cells });
      }
      if (rows.length > 0 && rows.some((row) => row.cells.some((cell) => cell.end > cell.start))) blocks.push({ kind: "table", rows });
    } else {
      // Anything else at body level (unknown or unsupported) still contributes its text.
      const value = normalizeExtractedText(inlineText(child));
      if (value) {
        blocks.push({ kind: "paragraph", ...append(value) });
        listDepth = -1;
      }
    }
  }
  return { text, blocks };
}

// ---------------------------------------------------------------------------------------------
// Structure (G2a) and the extraction result
// ---------------------------------------------------------------------------------------------

export type StructureStatus = "ready" | "failed";

export interface DocumentExtractionResult {
  extractionVersion: typeof EXTRACTION_VERSION;
  format: DocumentFormat;
  /** The canonical extracted text (what is stored as policy_documents.extracted_text). */
  text: string;
  textSha256: string;
  parserVersions: Record<string, string>;
  /** Independently verified PDF page count; null for DOCX. */
  pageCount: number | null;
  structureStatus: StructureStatus;
  /** Present only when structureStatus is "ready"; never a partial structure. */
  structure: DocumentStructure | null;
  structureFailure: { code: string; message: string } | null;
}

/**
 * Builds and independently re-checks the G2a structure for canonical text. Never throws: any
 * failure (limits, invalid structure, unexpected error) is reported as structureStatus "failed",
 * and the text itself is unaffected. Hints that G2a rejects are listed in structure.hintIssues and
 * leave no page or structural provenance behind.
 */
export function buildExtractionResult(input: {
  format: DocumentFormat;
  text: string;
  pageCount: number | null;
  hints: { blocks?: BlockHint[]; pages?: PageSpanHint[] };
}): DocumentExtractionResult {
  const base: Omit<DocumentExtractionResult, "structureStatus" | "structure" | "structureFailure"> = {
    extractionVersion: EXTRACTION_VERSION,
    format: input.format,
    text: input.text,
    textSha256: hashCanonicalText(input.text),
    parserVersions: { ...PARSER_VERSIONS[input.format] } as Record<string, string>,
    pageCount: input.pageCount,
  };
  const failed = (code: string, message: string): DocumentExtractionResult => ({
    ...base, structureStatus: "failed", structure: null, structureFailure: { code, message },
  });

  try {
    const result = buildDocumentStructure({ text: input.text, format: input.format, hints: input.hints, extractionVersion: EXTRACTION_VERSION });
    if (!result.ok) return failed(result.code, result.message);
    const structure = result.structure;

    const validation = validateDocumentStructure(input.text, structure);
    if (!validation.valid) return failed("invalid_structure", validation.errors[0] ?? "The structure failed validation.");
    if (structure.textSha256 !== base.textSha256) return failed("invalid_structure", "The structure is bound to different text.");
    if (input.format === "docx" && [...structure.elements, ...structure.sections].some((item) => item.pageStart !== null || item.pageEnd !== null)) {
      return failed("invalid_structure", "A DOCX structure must not carry page numbers.");
    }
    if (input.format === "pdf" && input.hints.pages && structure.hintIssues.some((issue) => issue.hint === "pages")) {
      // Version 2 builds the page spans itself; a rejected span means the text and pages disagree.
      return failed("invalid_page_spans", "The PDF page spans do not match the canonical text.");
    }
    if (input.hints.blocks && structure.hintIssues.some((issue) => issue.hint === "blocks")) {
      // Version 2 builds the block hints itself; G2a would fall back to plain-text detection without
      // them, which is not the document's real structure, so it is never reported as ready.
      return failed("invalid_block_hints", "The document's structural hints do not match the canonical text.");
    }
    return { ...base, structureStatus: "ready", structure, structureFailure: null };
  } catch {
    return failed("structure_error", "The document structure could not be built.");
  }
}
