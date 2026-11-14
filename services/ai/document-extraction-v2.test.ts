import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";

// Version 2 extraction (Gate 2b). DOCX runs through the real mammoth. PDF text comes from a mocked
// pdf-parse returning per-page text exactly as pdf-parse 2.4.5 does (`pages: [{ num, text }]`,
// empty pages as ""), because pdf.js itself cannot load inside Jest; the page tree is checked by
// the real verifier on synthetic PDF bytes. No network, no database (a fake records updates).

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: jest.fn(), storage: { from: jest.fn() } },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));
// G2c-5: structure table writes are tested in document-structure-persistence.service.test.ts; the
// real metadata validation still runs here.
jest.mock("@/services/ai/document-structure-persistence.service", () => ({
  ...jest.requireActual<typeof import("@/services/ai/document-structure-persistence.service")>("@/services/ai/document-structure-persistence.service"),
  removeStaleDocumentStructure: jest.fn(async () => undefined),
  persistDocumentStructure: jest.fn(async () => ({ status: "persisted", structureStatus: "ready", failureCode: null })),
}));
jest.mock("pdfjs-dist/legacy/build/pdf.worker.mjs", () => {
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: {} };
  return { WorkerMessageHandler: {} };
});
const mockPages: { current: Array<{ num: number; text: string }> } = { current: [] };
jest.mock("pdf-parse", () => ({
  PDFParse: jest.fn().mockImplementation(() => ({
    getInfo: jest.fn(async () => ({ total: mockPages.current.length })),
    getText: jest.fn(async () => ({
      total: mockPages.current.length,
      pages: mockPages.current,
      // What pdf-parse would also join (with its page markers); version 2 ignores it.
      text: mockPages.current.map((p) => `${p.text}\n\n-- ${p.num} of ${mockPages.current.length} --\n\n`).join(""),
    })),
    destroy: jest.fn(async () => undefined),
  })),
}));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { extractAndPersistDocumentText, MAX_PDF_PAGES } from "./document-analysis.service";
import {
  buildDocxCanonicalText,
  buildExtractionResult,
  buildPdfCanonicalText,
  CanonicalTextError,
  EXTRACTION_VERSION,
  normalizeExtractedText,
  PARSER_VERSIONS,
  type DocumentExtractionResult,
} from "./document-extraction-v2";
import { DOCUMENT_STRUCTURE_LIMITS, hashCanonicalText, hashDocumentStructure, validateDocumentStructure } from "./document-structure.service";
import { DocumentSignatureError, validateDocumentSignature } from "./document-signature.service";
import { buildSyntheticPdf } from "@/test/fixtures/synthetic-pdf";

/** The exact version 2 "ready" update (G2c-5); the hash is computed here, independently of the service. */
const readyUpdate = (text: string, format: "pdf" | "docx", pageCount: number | null) => ({
  extracted_text: text, processing_status: "ready", extraction_version: 2,
  text_sha256: createHash("sha256").update(text, "utf8").digest("hex"),
  parser_versions: format === "pdf" ? { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" } : { mammoth: "1.12.1" },
  page_count: pageCount,
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Records every policy_documents update; every update changes one row. */
function recordUpdates() {
  const updates: Array<Record<string, unknown>> = [];
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation(() => ({
    update: (values: Record<string, unknown>) => ({
      eq: () => ({ select: () => { updates.push(values); return Promise.resolve({ data: [{ id: "doc" }], error: null }); } }),
    }),
  }));
  return updates;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPages.current = [];
});

const P = (...texts: string[]) => texts.map((text, i) => ({ num: i + 1, text }));
const slice = (text: string, span: { start: number; end: number }) => text.slice(span.start, span.end);

async function extractPdf(pages: Array<{ num: number; text: string }>) {
  mockPages.current = pages;
  const updates = recordUpdates();
  const result = await extractAndPersistDocumentText({
    policyDocumentId: "doc-pdf", storagePath: "c/p/policy.pdf", fileType: "application/pdf",
    fileBytes: new Uint8Array(buildSyntheticPdf(pages.length)),
  });
  return { ...result, updates };
}

// ---------------------------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------------------------

describe("PDF canonical text (version 2)", () => {
  it("keeps a single page as the whole text, with one exact span", () => {
    const { text, pageSpans } = buildPdfCanonicalText(P("  Fire Safety\nKeep exits clear.  "), 1);
    expect(text).toBe("Fire Safety\nKeep exits clear.");
    expect(pageSpans).toEqual([{ page: 1, start: 0, end: text.length }]);
  });

  it("joins pages with one blank line and no page markers, with exact spans", () => {
    const { text, pageSpans } = buildPdfCanonicalText(P("Page one text.", "Page two\ttext.", "Page three."), 3);
    expect(text).toBe("Page one text.\n\nPage two text.\n\nPage three.");
    expect(pageSpans.map((span) => slice(text, span))).toEqual(["Page one text.", "Page two text.", "Page three."]);
    expect(text).not.toMatch(/-- \d+ of \d+ --/);
  });

  it("keeps every empty page (first, middle, last) as a zero-length span without shifting later text", () => {
    const { text, pageSpans } = buildPdfCanonicalText(P("", "Second.", "  \n ", "Fourth.", ""), 5);
    expect(text).toBe("Second.\n\nFourth.");
    expect(pageSpans).toEqual([
      { page: 1, start: 0, end: 0 },
      { page: 2, start: 0, end: 7 },
      { page: 3, start: 7, end: 7 },
      { page: 4, start: 9, end: 16 },
      { page: 5, start: 16, end: 16 },
    ]);
    expect(slice(text, pageSpans[3])).toBe("Fourth.");
  });

  it("keeps genuine text that looks like a page marker, and never takes page numbers from it", () => {
    const { text, pageSpans } = buildPdfCanonicalText(P("Intro.", "-- 9 of 9 --\nReal page two."), 2);
    expect(text).toBe("Intro.\n\n-- 9 of 9 --\nReal page two.");
    expect(pageSpans[1]).toEqual({ page: 2, start: 8, end: text.length });
  });

  it("produces text that is already normalized (the same normalization contract as version 1)", () => {
    const { text } = buildPdfCanonicalText(P("A  b\r\nc\n\n\n\nd", "e"), 2);
    expect(normalizeExtractedText(text)).toBe(text);
  });

  it.each([
    ["fewer page texts than verified pages", P("one"), 2],
    ["more page texts than verified pages", P("one", "two"), 1],
    ["pages out of order", [{ num: 2, text: "two" }, { num: 1, text: "one" }], 2],
    ["a skipped page number", [{ num: 1, text: "one" }, { num: 3, text: "three" }], 2],
  ])("refuses %s", (_label, pages, count) => {
    expect(() => buildPdfCanonicalText(pages, count)).toThrow(CanonicalTextError);
  });

  it("handles 500 pages", () => {
    const pages = Array.from({ length: MAX_PDF_PAGES }, (_, i) => ({ num: i + 1, text: i % 7 === 0 ? "" : `Page ${i + 1} body text.` }));
    const { text, pageSpans } = buildPdfCanonicalText(pages, MAX_PDF_PAGES);
    expect(pageSpans).toHaveLength(500);
    pageSpans.forEach((span, i) => expect(slice(text, span)).toBe(normalizeExtractedText(pages[i].text)));
  });
});

describe("PDF extraction through extractAndPersistDocumentText", () => {
  it("stores the version 2 canonical text and returns a ready structure with verified pages", async () => {
    const { text, extraction, updates } = await extractPdf(P("1. Fire Safety\nKeep exits clear at all times.", "", "2. Evacuation\nLeave by the nearest safe exit."));

    expect(text).toBe("1. Fire Safety\nKeep exits clear at all times.\n\n2. Evacuation\nLeave by the nearest safe exit.");
    expect(updates.at(-1)).toEqual(readyUpdate(text, "pdf", 3));
    expect(extraction).toMatchObject({
      extractionVersion: 2, format: "pdf", text, textSha256: hashCanonicalText(text), pageCount: 3,
      parserVersions: { "pdf-parse": "2.4.5", "pdfjs-dist": "5.4.296" }, structureStatus: "ready", structureFailure: null,
    });
    const structure = extraction.structure!;
    expect(validateDocumentStructure(text, structure).valid).toBe(true);
    expect(structure.hintIssues).toEqual([]);
    expect(structure.elements.map((e) => [e.type, slice(text, e), e.pageStart])).toEqual([
      ["heading", "1. Fire Safety", 1], ["separator", "\n", 1], ["paragraph", "Keep exits clear at all times.", 1],
      ["separator", "\n\n", null],
      ["heading", "2. Evacuation", 3], ["separator", "\n", 3], ["paragraph", "Leave by the nearest safe exit.", 3],
    ]);
  });

  it("still refuses a PDF whose real page tree exceeds 500 pages, before any text is built", async () => {
    mockPages.current = [];
    recordUpdates();
    await expect(extractAndPersistDocumentText({
      policyDocumentId: "doc", storagePath: "c/p/x.pdf", fileType: "application/pdf", fileBytes: new Uint8Array(buildSyntheticPdf(501)),
    })).rejects.toThrow("The PDF has more than 500 pages.");
  });

  it("refuses when pdf-parse's pages do not match the verified page tree", async () => {
    mockPages.current = P("Only one page of text for a three-page document, long enough.");
    recordUpdates();
    await expect(extractAndPersistDocumentText({
      policyDocumentId: "doc", storagePath: "c/p/x.pdf", fileType: "application/pdf", fileBytes: new Uint8Array(buildSyntheticPdf(3)),
    })).rejects.toThrow("The PDF page tree could not be verified.");
  });
});

// ---------------------------------------------------------------------------------------------
// DOCX (real mammoth)
// ---------------------------------------------------------------------------------------------

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:v="urn:schemas-microsoft-com:vml"';
const para = (text: string | null, opts: { style?: string; num?: { id: number; level: number } } = {}) =>
  `<w:p><w:pPr>${opts.style ? `<w:pStyle w:val="${opts.style}"/>` : ""}${opts.num ? `<w:numPr><w:ilvl w:val="${opts.num.level}"/><w:numId w:val="${opts.num.id}"/></w:numPr>` : ""}</w:pPr>${text === null ? "" : `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`}</w:p>`;
const cell = (inner: string) => `<w:tc>${inner}</w:tc>`;
const DRAWING = `<w:r><w:drawing><wp:inline><wp:docPr id="1" name="Pic" descr="secret alt text"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
const STYLES = `<?xml version="1.0"?><w:styles ${W}>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/></w:style></w:styles>`;
const NUMBERING = `<?xml version="1.0"?><w:numbering ${W}>
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

async function docx(body: string): Promise<Buffer> {
  const JSZip = (await import("jszip" as string)).default ?? (await import("jszip" as string));
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rN" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`);
  zip.file("word/styles.xml", STYLES);
  zip.file("word/numbering.xml", NUMBERING);
  zip.file("word/media/image1.png", PNG);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function extractDocx(body: string) {
  const updates = recordUpdates();
  const result = await extractAndPersistDocumentText({
    policyDocumentId: "doc-docx", storagePath: "c/p/policy.docx", fileType: DOCX, fileBytes: new Uint8Array(await docx(body)),
  });
  return { ...result, updates };
}

const FULL_BODY = [
  para("Fire &amp; Evacuation Policy", { style: "Title" }),
  para("1. Scope", { style: "Heading1" }),
  para("This policy applies to all staff &lt;including contractors&gt;."),
  para(null),
  para("1.1 Emergency exits", { style: "Heading2" }),
  para("1.1.1 Signage", { style: "Heading3" }),
  para("Keep exits clear.", { num: { id: 1, level: 0 } }),
  para("Never wedge fire doors open.", { num: { id: 1, level: 0 } }),
  para("Report blocked doors at once.", { num: { id: 1, level: 1 } }),
  para("Raise the alarm.", { num: { id: 2, level: 0 } }),
  para("Leave by the nearest exit.", { num: { id: 2, level: 0 } }),
  `<w:tbl><w:tr>${cell(para("Hazard"))}${cell(para("Control"))}</w:tr><w:tr>${cell(para("Hot work"))}${cell(para(null))}</w:tr></w:tbl>`,
  `<w:p><w:r><w:t>WARNING: do not use lifts.</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>Use the stairs.</w:t></w:r></w:p>`,
  `<w:p>${DRAWING}<w:r><w:t>Diagram of the assembly point.</w:t></w:r></w:p>`,
].join("");

describe("DOCX extraction (version 2, real mammoth)", () => {
  it("builds canonical text with headings, lists, a table, entities and a line break", async () => {
    const { text, extraction, updates } = await extractDocx(FULL_BODY);

    expect(text).toBe([
      "Fire & Evacuation Policy", "1. Scope", "This policy applies to all staff <including contractors>.",
      "1.1 Emergency exits", "1.1.1 Signage", "Keep exits clear.", "Never wedge fire doors open.", "Report blocked doors at once.",
      "Raise the alarm.", "Leave by the nearest exit.", "Hazard", "Control", "Hot work",
      "WARNING: do not use lifts.\nUse the stairs.", "Diagram of the assembly point.",
    ].join("\n\n"));
    expect(updates.at(-1)).toEqual(readyUpdate(text, "docx", null));
    expect(extraction).toMatchObject({ extractionVersion: 2, format: "docx", pageCount: null, parserVersions: { mammoth: "1.12.1" }, structureStatus: "ready" });

    const structure = extraction.structure!;
    expect(structure.hintIssues).toEqual([]);
    expect(validateDocumentStructure(text, structure).valid).toBe(true);
    const content = structure.elements.filter((e) => e.type !== "separator").map((e) => [e.type, slice(text, e), e.level, e.ordered]);
    expect(content).toEqual([
      ["paragraph", "Fire & Evacuation Policy", null, null], // unknown style "Title" stays a paragraph
      ["heading", "1. Scope", 1, null],
      ["paragraph", "This policy applies to all staff <including contractors>.", null, null],
      ["heading", "1.1 Emergency exits", 2, null],
      ["heading", "1.1.1 Signage", 3, null],
      ["list_item", "Keep exits clear.", 0, false],
      ["list_item", "Never wedge fire doors open.", 0, false],
      ["list_item", "Report blocked doors at once.", 1, false],
      ["list_item", "Raise the alarm.", 0, true],
      ["list_item", "Leave by the nearest exit.", 0, true],
      ["table", "Hazard\n\nControl\n\nHot work", null, null],
      ["table_row", "Hazard\n\nControl", null, null],
      ["table_cell", "Hazard", null, null],
      ["table_cell", "Control", null, null],
      ["table_row", "Hot work", null, null],
      ["table_cell", "Hot work", null, null],
      ["table_cell", "", null, null], // the empty cell keeps its place
      ["paragraph", "WARNING: do not use lifts.\nUse the stairs.", null, null],
      ["paragraph", "Diagram of the assembly point.", null, null],
    ]);
    // Nested list item points at its parent item; headings nest by Word level.
    const items = structure.elements.filter((e) => e.type === "list_item");
    expect(items[2].parentOrdinal).toBe(items[1].ordinal);
    const sections = structure.sections.map((s) => [s.headingOrdinal === null ? null : slice(text, structure.elements[s.headingOrdinal]), s.parentOrdinal]);
    expect(sections).toEqual([[null, null], ["1. Scope", null], ["1.1 Emergency exits", 1], ["1.1.1 Signage", 2]]);
  });

  it("fixes the version 1 line-break gluing: text after <w:br/> is a new line", async () => {
    const { text } = await extractDocx(`<w:p><w:r><w:t>Do not use lifts.</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>Line after break.</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>After a page break, long enough text.</w:t></w:r></w:p>`);
    expect(text).toBe("Do not use lifts.\nLine after break.\nAfter a page break, long enough text.");
    expect(text).not.toContain("lifts.Line");
  });

  it("never gives DOCX elements or sections a page", async () => {
    const { extraction } = await extractDocx(FULL_BODY);
    const structure = extraction.structure!;
    expect([...structure.elements, ...structure.sections].every((item) => item.pageStart === null && item.pageEnd === null)).toBe(true);
  });

  it("does not extract image alt text or store any HTML", async () => {
    const { text, extraction } = await extractDocx(FULL_BODY);
    expect(text).not.toContain("secret alt text");
    expect(JSON.stringify(extraction)).not.toMatch(/<p>|<img|<table|data:image/);
  });

  it("fails extraction (not just structure) for a malformed DOCX", async () => {
    recordUpdates();
    await expect(extractAndPersistDocumentText({
      policyDocumentId: "doc", storagePath: "c/p/x.docx", fileType: DOCX, fileBytes: new Uint8Array(Buffer.from("PK\u0003\u0004 not really a zip")),
    })).rejects.toThrow();
  });

  it("is deterministic: the same bytes give the same text, structure and hash", async () => {
    const bytes = new Uint8Array(await docx(FULL_BODY));
    const run = async () => {
      recordUpdates();
      return (await extractAndPersistDocumentText({ policyDocumentId: "doc", storagePath: "c/p/x.docx", fileType: DOCX, fileBytes: bytes })).extraction;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(hashDocumentStructure(a.structure!)).toBe(hashDocumentStructure(b.structure!));
  });
});

describe("mammoth empty-document optimisation (verified, not assumed)", () => {
  it("reads no image and produces no HTML when transformDocument returns an empty document", async () => {
    const mammoth = await import("mammoth");
    const buffer = await docx(FULL_BODY);
    let reads = 0;
    const convertImage = mammoth.images.imgElement(async (image) => {
      reads += 1;
      await image.read("base64");
      return { src: "" };
    });

    const normal = await mammoth.convertToHtml({ buffer }, { convertImage });
    expect(reads).toBe(1);
    expect(normal.value).toContain("<table>");

    reads = 0;
    let captured: { children?: unknown[] } | null = null;
    const empty = await mammoth.convertToHtml({ buffer }, {
      convertImage,
      transformDocument: (document: { children?: unknown[] }) => {
        captured = document;
        return { ...document, children: [] };
      },
    });
    expect(reads).toBe(0);
    expect(empty.value).toBe("");
    expect((captured as { children?: unknown[] } | null)?.children?.length).toBeGreaterThan(0);
  });

  it("does not discard text the walker needs: version 2 holds exactly mammoth's raw text, apart from whitespace", async () => {
    const mammoth = await import("mammoth");
    const buffer = await docx(FULL_BODY);
    const raw = await mammoth.extractRawText({ buffer });
    const { text } = await extractDocx(FULL_BODY);
    const squash = (value: string) => value.replace(/\s+/g, "");
    expect(squash(text)).toBe(squash(raw.value));
  });
});

describe("DOCX review corrections (G2b review)", () => {
  it("keeps paragraph boundaries inside a text box nested in a run instead of gluing them", async () => {
    const body = `<w:p><w:r><w:t>Before the box,</w:t></w:r><w:r><w:object><v:shape><v:textbox><w:txbxContent>${para("Box line one.")}${para("Box line two.")}</w:txbxContent></v:textbox></v:shape></w:object></w:r><w:r><w:t>after the box, long enough.</w:t></w:r></w:p>`;
    const { text, extraction } = await extractDocx(body);
    expect(text).toBe("Before the box,\n\nBox line one.\n\nBox line two.\n\nafter the box, long enough.");
    expect(text).not.toContain("Box line one.Box line two.");
    expect(extraction.structureStatus).toBe("ready");
    expect(validateDocumentStructure(text, extraction.structure!).valid).toBe(true);
  });

  it("keeps the real structure when a list starts at Word level 1 or resumes after an unnumbered paragraph", async () => {
    const body = [
      para("1. Scope", { style: "Heading1" }),
      para("Orphan item at Word level one.", { num: { id: 1, level: 1 } }),
      para("An unnumbered note between items."),
      para("Resumes at Word level one.", { num: { id: 1, level: 1 } }),
      para("Top item.", { num: { id: 1, level: 0 } }),
      para("Child item.", { num: { id: 1, level: 1 } }),
      `<w:tbl><w:tr>${cell(para("Hazard"))}${cell(para("Control"))}</w:tr></w:tbl>`,
    ].join("");
    const { text, extraction } = await extractDocx(body);
    expect(extraction.structureStatus).toBe("ready");
    const structure = extraction.structure!;
    expect(structure.hintIssues).toEqual([]);
    expect(validateDocumentStructure(text, structure).valid).toBe(true);
    const content = structure.elements.filter((e) => e.type !== "separator").map((e) => [e.type, slice(text, e), e.level, e.method]);
    expect(content).toEqual([
      ["heading", "1. Scope", 1, "docx_style"],
      ["list_item", "Orphan item at Word level one.", 0, "parser_hint"],
      ["paragraph", "An unnumbered note between items.", null, "parser_hint"],
      ["list_item", "Resumes at Word level one.", 0, "parser_hint"],
      ["list_item", "Top item.", 0, "parser_hint"],
      ["list_item", "Child item.", 1, "parser_hint"],
      ["table", "Hazard\n\nControl", null, "parser_hint"],
      ["table_row", "Hazard\n\nControl", null, "parser_hint"],
      ["table_cell", "Hazard", null, "parser_hint"],
      ["table_cell", "Control", null, "parser_hint"],
    ]);
    const items = structure.elements.filter((e) => e.type === "list_item");
    expect(items.map((e) => e.parentOrdinal)).toEqual([null, null, null, items[2].ordinal]);
  });

  it("never nests a list item more than one level below the item before it", () => {
    const item = (value: string, level: string) => ({ type: "paragraph", numbering: { level, isOrdered: true }, children: [{ type: "text", value }] });
    const { blocks } = buildDocxCanonicalText({ type: "document", children: [item("A", "0"), item("B", "3"), item("C", "5"), item("D", "0")] });
    expect(blocks.map((b) => (b.kind === "list_item" ? b.level : null))).toEqual([0, 1, 2, 0]);
  });

  it("reports a structure failure, not a plain-text fallback, when block hints are rejected", () => {
    const text = "Heading text\n\nBody text here.";
    const result = buildExtractionResult({ format: "docx", text, pageCount: null, hints: { blocks: [{ kind: "heading", start: 0, end: 12, level: 1 }, { kind: "list_item", start: 14, end: text.length, level: 2, ordered: false }] } });
    expect(result).toMatchObject({ structureStatus: "failed", structure: null, structureFailure: { code: "invalid_block_hints" } });
    expect(result.text).toBe(text);
    expect(result.textSha256).toBe(hashCanonicalText(text));
  });
});

describe("DOCX canonical text (pure)", () => {
  it("turns a whitespace-only cell into an empty cell and skips empty paragraphs", () => {
    const { text, blocks } = buildDocxCanonicalText({
      type: "document",
      children: [
        { type: "paragraph", children: [{ type: "run", children: [{ type: "text", value: "   " }] }] },
        { type: "table", children: [{ type: "tableRow", children: [
          { type: "tableCell", children: [{ type: "paragraph", children: [{ type: "run", children: [{ type: "text", value: "A" }] }] }] },
          { type: "tableCell", children: [{ type: "paragraph", children: [{ type: "run", children: [{ type: "tab" }] }] }] },
        ] }] },
      ],
    });
    expect(text).toBe("A");
    expect(blocks).toEqual([{ kind: "table", rows: [{ cells: [{ start: 0, end: 1 }, { start: 1, end: 1 }] }] }]);
  });

  it("keeps the text of unsupported body elements as paragraphs", () => {
    const { text, blocks } = buildDocxCanonicalText({ type: "document", children: [{ type: "somethingNew", children: [{ type: "text", value: "Kept text." }] }] });
    expect(text).toBe("Kept text.");
    expect(blocks).toEqual([{ kind: "paragraph", start: 0, end: 10 }]);
  });

  it("keeps the existing 64 MiB decompression limit in front of extraction (S1 still refuses a bomb)", () => {
    const xml = Buffer.alloc(65 * 1024 * 1024, 0x20);
    const data = deflateRawSync(xml);
    // A one-entry ZIP whose single entry would inflate past the cap.
    const name = Buffer.from("word/document.xml");
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(xml.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(xml.length, 24); central.writeUInt16LE(name.length, 28);
    const cdOffset = 30 + name.length + data.length;
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(cdOffset, 16);
    const bytes = Buffer.concat([local, name, data, central, name, eocd]);
    expect(() => validateDocumentSignature(new Uint8Array(bytes), "bomb.docx")).toThrow(DocumentSignatureError);
    expect(() => validateDocumentSignature(new Uint8Array(bytes), "bomb.docx")).toThrow("The declared uncompressed size is too large.");
  });
});

// ---------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------

describe("extraction result and structure binding", () => {
  it("records parser versions that match the installed packages", () => {
    const installed = (pkg: string) => JSON.parse(readFileSync(path.join(process.cwd(), "node_modules", pkg, "package.json"), "utf8")).version;
    expect(PARSER_VERSIONS.pdf).toEqual({ "pdf-parse": installed("pdf-parse"), "pdfjs-dist": installed("pdfjs-dist") });
    expect(PARSER_VERSIONS.docx).toEqual({ mammoth: installed("mammoth") });
    expect(EXTRACTION_VERSION).toBe(2);
  });

  it("binds the structure to exactly the canonical text (hash and validator)", () => {
    const text = "1. Scope\nAll staff.\n\n2. Exits\nKeep them clear.";
    const result = buildExtractionResult({ format: "pdf", text, pageCount: 2, hints: { pages: [{ page: 1, start: 0, end: 19 }, { page: 2, start: 21, end: text.length }] } });
    expect(result.structureStatus).toBe("ready");
    expect(result.textSha256).toBe(hashCanonicalText(text));
    expect(result.structure!.textSha256).toBe(result.textSha256);
    expect(result.structure!.extractionVersion).toBe(2);
    expect(validateDocumentStructure(`${text} `, result.structure!).valid).toBe(false);
  });

  it("reports a structure failure, with no structure, when page spans disagree with the text (no false provenance)", () => {
    const text = "Page one.\n\nPage two.";
    const result = buildExtractionResult({ format: "pdf", text, pageCount: 2, hints: { pages: [{ page: 1, start: 0, end: 5 }, { page: 2, start: 11, end: text.length }] } });
    expect(result).toMatchObject({ structureStatus: "failed", structure: null, structureFailure: { code: "invalid_page_spans" } });
    expect(result.text).toBe(text);
  });

  it("keeps the text ready when only the structure fails (signal limit), and never reports a partial structure", async () => {
    const words = Array.from({ length: DOCUMENT_STRUCTURE_LIMITS.maxSignals + 1 }, () => "fire").join(" ");
    const { text, extraction, updates } = await extractPdf(P(words));
    expect(text).toBe(words);
    expect(updates.at(-1)).toEqual(readyUpdate(words, "pdf", 1));
    expect(extraction).toMatchObject({ structureStatus: "failed", structure: null, structureFailure: { code: "signal_limit_exceeded" } });
  });

  it("does not truncate: the stored text is the full canonical text", async () => {
    const pages = Array.from({ length: 20 }, (_, i) => ({ num: i + 1, text: `Page ${i + 1}: ${"Hazard reporting text. ".repeat(50)}` }));
    const { text, extraction } = await extractPdf(pages);
    expect(text.length).toBe(pages.reduce((sum, p) => sum + normalizeExtractedText(p.text).length, 0) + 2 * 19);
    expect((extraction as DocumentExtractionResult).structureStatus).toBe("ready");
    const pageOf = (n: number) => extraction.structure!.elements.filter((e) => e.type !== "separator" && e.pageStart === n);
    expect(pageOf(20).map((e) => slice(text, e)).join("")).toBe(normalizeExtractedText(pages[19].text));
  });
});
