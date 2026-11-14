import { describe, expect, it } from "@jest/globals";
import {
  buildDocumentStructure,
  detectHeadingLine,
  DOCUMENT_STRUCTURE_LIMITS,
  DOCUMENT_STRUCTURE_VERSION,
  findSafetySignals,
  hashCanonicalText,
  hashDocumentStructure,
  SAFETY_SIGNAL_TERMS,
  validateDocumentStructure,
  type BuildDocumentStructureInput,
  type DocumentStructure,
  type StructureHints,
} from "./document-structure.service";

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** Builds, requires success, and independently re-validates the result against the text. */
function build(text: string, format: "pdf" | "docx" = "pdf", hints?: StructureHints, extra: Partial<BuildDocumentStructureInput> = {}): DocumentStructure {
  const result = buildDocumentStructure({ text, format, hints, ...extra });
  if (!result.ok) throw new Error(`build failed: ${result.code} ${result.message} ${JSON.stringify(result.errors ?? [])}`);
  expect(validateDocumentStructure(text, result.structure)).toEqual({ valid: true, errors: [] });
  return result.structure;
}

const leaves = (structure: DocumentStructure) => structure.elements.filter((e) => e.type !== "table" && e.type !== "table_row");
const shape = (structure: DocumentStructure, text: string) =>
  structure.elements.map((e) => [e.type, text.slice(e.start, e.end)]);
const contentShape = (structure: DocumentStructure, text: string) =>
  structure.elements.filter((e) => e.type !== "separator").map((e) => [e.type, text.slice(e.start, e.end)]);
const reconstruct = (structure: DocumentStructure, text: string) => leaves(structure).map((e) => text.slice(e.start, e.end)).join("");
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const failure = (input: BuildDocumentStructureInput) => {
  const result = buildDocumentStructure(input);
  if (result.ok) throw new Error("expected a failure");
  return result;
};

// ---------------------------------------------------------------------------------------------
// Coverage and offsets
// ---------------------------------------------------------------------------------------------

describe("coverage and offsets", () => {
  it("returns a valid empty structure for empty text", () => {
    const structure = build("");
    expect(structure).toMatchObject({ structureVersion: DOCUMENT_STRUCTURE_VERSION, textLength: 0, elements: [], sections: [], signals: [], hintIssues: [] });
    expect(structure.textSha256).toBe(hashCanonicalText(""));
  });

  it("represents one paragraph as one element", () => {
    const text = "Keep exits clear at all times.";
    expect(shape(build(text), text)).toEqual([["paragraph", text]]);
  });

  it("separates paragraphs with explicit separators", () => {
    const text = "First paragraph here.\n\nSecond paragraph here.\n\nThird.";
    expect(shape(build(text), text)).toEqual([
      ["paragraph", "First paragraph here."], ["separator", "\n\n"],
      ["paragraph", "Second paragraph here."], ["separator", "\n\n"], ["paragraph", "Third."],
    ]);
  });

  it("keeps runs of blank lines as one separator", () => {
    const text = "One paragraph.\n\n\n\n \n\nAnother paragraph.";
    expect(shape(build(text), text)).toEqual([["paragraph", "One paragraph."], ["separator", "\n\n\n\n \n\n"], ["paragraph", "Another paragraph."]]);
  });

  it("covers leading and trailing whitespace with separators", () => {
    const text = "  \n Indented paragraph.  \n\n";
    expect(shape(build(text), text)).toEqual([["separator", "  \n "], ["paragraph", "Indented paragraph."], ["separator", "  \n\n"]]);
  });

  it("keeps lines of one block in one paragraph, including the line breaks", () => {
    const text = "All staff must keep exits clear at all times and\nreport blocked exits to the supervisor.";
    expect(shape(build(text), text)).toEqual([["paragraph", text]]);
  });

  it("uses UTF-16 offsets consistently, including emoji and accented text", () => {
    const text = "🔥 Fire exits must stay clear.\n\nČeský odstavec s textem.";
    const structure = build(text);
    expect(reconstruct(structure, text)).toBe(text);
    expect(structure.elements[0]).toMatchObject({ start: 0, end: "🔥 Fire exits must stay clear.".length });
    const fire = structure.signals.find((signal) => signal.term === "fire")!;
    expect(fire.start).toBe(3); // "🔥" is two UTF-16 code units, then a space.
    expect(text.slice(fire.start, fire.end)).toBe("Fire");
  });

  it("reconstructs the text exactly from leaf elements, with no gaps or overlaps", () => {
    const text = "SAFETY POLICY\n\n1. Scope\nThis applies to everyone.\n\n2. Exits\nKeep exits clear.\n";
    const structure = build(text);
    expect(reconstruct(structure, text)).toBe(text);
    let position = 0;
    for (const element of leaves(structure)) {
      expect(element.start).toBe(position);
      position = element.end;
    }
    expect(position).toBe(text.length);
  });

  describe("the validator rejects broken structures on its own", () => {
    const text = "1. Scope\nEveryone.\n\n2. Fire Exits\nKeep fire exits clear.";
    const good = () => clone(build(text));

    it("detects a gap", () => {
      const structure = good();
      structure.elements[1].start += 1;
      expect(validateDocumentStructure(text, structure).errors.join(" ")).toMatch(/gap or overlap/);
    });

    it("detects an overlap", () => {
      const structure = good();
      structure.elements[0].end += 2;
      expect(validateDocumentStructure(text, structure).valid).toBe(false);
    });

    it("detects an out-of-range element", () => {
      const structure = good();
      structure.elements.at(-1)!.end = text.length + 5;
      expect(validateDocumentStructure(text, structure).errors.join(" ")).toMatch(/invalid range/);
    });

    it("detects missing coverage at the end", () => {
      const structure = good();
      structure.elements.pop();
      expect(validateDocumentStructure(text, structure).valid).toBe(false);
    });

    it("detects an invalid parent reference (forward reference / cycle)", () => {
      const structure = good();
      structure.elements[0].parentOrdinal = 2;
      expect(validateDocumentStructure(text, structure).errors.join(" ")).toMatch(/invalid parent/);
      const selfParent = good();
      selfParent.elements[1].parentOrdinal = 1;
      expect(validateDocumentStructure(text, selfParent).errors.join(" ")).toMatch(/invalid parent/);
    });

    it("detects a separator that holds text", () => {
      const structure = good();
      const separator = structure.elements.findIndex((e) => e.type === "separator");
      structure.elements[separator].type = "separator";
      structure.elements[separator - 1].end -= 1;
      structure.elements[separator].start -= 1;
      expect(validateDocumentStructure(text, structure).errors.join(" ")).toMatch(/separator .* holds text|not trimmed/);
    });

    it("detects a structure that belongs to different text (hash and length binding)", () => {
      const structure = good();
      const other = text.replace("Everyone.", "Everybody");
      expect(validateDocumentStructure(other, structure).errors.join(" ")).toMatch(/textSha256 does not match/);
    });

    it("detects tampered signals and sections", () => {
      const structure = good();
      structure.signals[0].end += 1;
      expect(validateDocumentStructure(text, structure).valid).toBe(false);
      const sections = good();
      sections.sections[0].start = 3;
      expect(validateDocumentStructure(text, sections).valid).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Headings and sections
// ---------------------------------------------------------------------------------------------

describe("heading detection", () => {
  it.each([
    ["1. Scope", "numbering_pattern", 1],
    ["1 Scope", "numbering_pattern", 1],
    ["1.1 Emergency exits", "numbering_pattern", 2],
    ["2.3.4 Fire wardens", "numbering_pattern", 3],
    ["IV. Definitions", "roman_numeral", null],
    ["I. Introduction", "roman_numeral", null],
    ["(a) Visitors on site", "lettered_clause", null],
    ["b) Contractors", "lettered_clause", null],
    ["C. Scope of This Policy", "lettered_clause", null],
    ["FIRE SAFETY", "caps_line", null],
    ["Emergency Evacuation Procedure", "title_case", null],
    ["Use of Personal Protective Equipment", "title_case", null],
  ])("detects %j as %s (level %s)", (line, method, level) => {
    expect(detectHeadingLine(line, null)).toEqual({ method, level });
  });

  it.each([
    ["a sentence with a final period", "Keep exits clear."],
    ["a numbered sentence", "1. Keep exits clear at all times."],
    ["a sentence-case instruction", "Report hazards immediately"],
    ["a line ending with a colon", "The following rules apply:"],
    ["more than 12 words", "Every Employee Must Keep Every Fire Exit And Escape Route Clear Of Stock And Waste"],
    ["a number alone", "2025"],
    ["a single capitalised word", "Introduction"],
  ])("does not treat %s as a heading", (_label, line) => {
    expect(detectHeadingLine(line, null)).toBeNull();
  });

  it("validates roman numerals instead of accepting any run of numeral letters", () => {
    expect(detectHeadingLine("IIII. Something", null)?.method).not.toBe("roman_numeral");
    expect(detectHeadingLine("XIV. Records", null)).toEqual({ method: "roman_numeral", level: null });
  });

  it("does not treat a wrapped continuation of an unfinished line as a title-case or caps heading", () => {
    expect(detectHeadingLine("Report Blocked Exits", "All staff must keep exits clear at all times and")).toBeNull();
    expect(detectHeadingLine("Report Blocked Exits", "This sentence is finished.")).toEqual({ method: "title_case", level: null });
    // Numbered headings are recognised regardless of the previous line.
    expect(detectHeadingLine("2. Hot work", "an unfinished line")).toEqual({ method: "numbering_pattern", level: 1 });
  });

  it("uses Word heading styles from DOCX hints, and does not second-guess hinted paragraphs", () => {
    const text = "Scope\n\n1. This is a numbered paragraph in Word";
    const structure = build(text, "docx", {
      blocks: [{ kind: "heading", start: 0, end: 5, level: 2 }, { kind: "paragraph", start: 7, end: text.length }],
    });
    expect(structure.elements.map((e) => [e.type, e.method, e.level])).toEqual([
      ["heading", "docx_style", 2], ["separator", "whitespace", null], ["paragraph", "parser_hint", null],
    ]);
  });

  it("keeps an unknown DOCX heading level as unknown", () => {
    const text = "Overview\n\nBody text.";
    const structure = build(text, "docx", { blocks: [{ kind: "heading", start: 0, end: 8, level: null }, { kind: "paragraph", start: 10, end: text.length }] });
    expect(structure.elements[0]).toMatchObject({ type: "heading", level: null, method: "docx_style" });
  });
});

describe("sections", () => {
  const sectionText = (structure: DocumentStructure, text: string) =>
    structure.sections.map((s) => ({
      heading: s.headingOrdinal === null ? null : text.slice(structure.elements[s.headingOrdinal].start, structure.elements[s.headingOrdinal].end),
      parent: s.parentOrdinal,
      text: text.slice(s.start, s.end),
    }));

  it("derives nested sections from numbered headings, with a preamble", () => {
    const text = "Introductory note before any heading.\n\n1. Scope\nAll staff.\n\n1.1 Exits\nKeep exits clear.\n\n1.1.1 Signs\nSigns stay lit.\n\n2. Hot Work\nPermits required.";
    const structure = build(text);
    expect(sectionText(structure, text)).toEqual([
      { heading: null, parent: null, text: "Introductory note before any heading.\n\n" },
      { heading: "1. Scope", parent: null, text: "1. Scope\nAll staff.\n\n1.1 Exits\nKeep exits clear.\n\n1.1.1 Signs\nSigns stay lit.\n\n" },
      { heading: "1.1 Exits", parent: 1, text: "1.1 Exits\nKeep exits clear.\n\n1.1.1 Signs\nSigns stay lit.\n\n" },
      { heading: "1.1.1 Signs", parent: 2, text: "1.1.1 Signs\nSigns stay lit.\n\n" },
      { heading: "2. Hot Work", parent: null, text: "2. Hot Work\nPermits required." },
    ]);
    expect(structure.sections[3].headingOrdinals).toEqual([
      structure.sections[1].headingOrdinal, structure.sections[2].headingOrdinal, structure.sections[3].headingOrdinal,
    ]);
  });

  it("gives a document without headings one section covering everything", () => {
    const text = "Just a paragraph.\n\nAnd another one.";
    expect(build(text).sections).toEqual([
      { ordinal: 0, parentOrdinal: null, headingOrdinal: null, headingOrdinals: [], level: null, start: 0, end: text.length, pageStart: null, pageEnd: null },
    ]);
  });

  it("has no preamble when the text starts with a heading", () => {
    const text = "1. Scope\nEveryone.";
    expect(build(text).sections.map((s) => s.headingOrdinal)).toEqual([0]);
  });

  it("does not invent a hierarchy for headings of unknown level", () => {
    const text = "FIRE SAFETY\n\nGeneral text.\n\n1.1 Exits\nKeep clear.\n\nFIRST AID\n\nKits are checked.";
    const structure = build(text);
    expect(sectionText(structure, text).map((s) => [s.heading, s.parent])).toEqual([
      ["FIRE SAFETY", null], ["1.1 Exits", null], ["FIRST AID", null],
    ]);
  });

  it("never discards text: top-level sections cover the whole text", () => {
    const text = "Lead in.\n\nFIRE SAFETY\n\nBody.\n\n1. Part One\nMore body.";
    const top = build(text).sections.filter((s) => s.parentOrdinal === null);
    expect(top.map((s) => text.slice(s.start, s.end)).join("")).toBe(text);
  });
});

// ---------------------------------------------------------------------------------------------
// Lists and tables (parser hints)
// ---------------------------------------------------------------------------------------------

describe("lists and tables from parser hints", () => {
  const LIST = "Keep exits clear.\n\nNever wedge fire doors.\n\nReport blocked doors.\n\nRaise the alarm.";
  const at = (text: string, part: string) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length });

  it("builds ordered and unordered lists with nesting", () => {
    const structure = build(LIST, "docx", {
      blocks: [
        { kind: "list_item", ...at(LIST, "Keep exits clear."), level: 0, ordered: false },
        { kind: "list_item", ...at(LIST, "Never wedge fire doors."), level: 0, ordered: false },
        { kind: "list_item", ...at(LIST, "Report blocked doors."), level: 1, ordered: false },
        { kind: "list_item", ...at(LIST, "Raise the alarm."), level: 0, ordered: true },
      ],
    });
    const items = structure.elements.filter((e) => e.type === "list_item");
    expect(items.map((e) => [LIST.slice(e.start, e.end), e.level, e.ordered])).toEqual([
      ["Keep exits clear.", 0, false], ["Never wedge fire doors.", 0, false], ["Report blocked doors.", 1, false], ["Raise the alarm.", 0, true],
    ]);
    expect(items[2].parentOrdinal).toBe(items[1].ordinal);
    expect(items[0].parentOrdinal).toBeNull();
  });

  it("rejects list nesting that skips a level, and falls back to plain text with an explicit issue", () => {
    const structure = build(LIST, "docx", { blocks: [{ kind: "list_item", ...at(LIST, "Keep exits clear."), level: 1, ordered: false }] });
    expect(structure.hintIssues).toEqual([expect.objectContaining({ hint: "blocks", code: "invalid_block_hints" })]);
    expect(structure.hintIssues[0].message).toMatch(/nested at level 1 without a list item at level 0/);
    expect(structure.elements.some((e) => e.type === "list_item")).toBe(false);
  });

  const TABLE = "Controls\n\nHazard\n\nControl\n\nHot work\n\nPermit and fire watch\n\nAfter the table.";

  it("builds a table with rows and cells whose ranges and parents are consistent", () => {
    const structure = build(TABLE, "docx", {
      blocks: [
        { kind: "paragraph", ...at(TABLE, "Controls") },
        { kind: "table", rows: [{ cells: [at(TABLE, "Hazard"), at(TABLE, "Control\n")] }, { cells: [at(TABLE, "Hot work"), at(TABLE, "Permit and fire watch")] }] },
        { kind: "paragraph", ...at(TABLE, "After the table.") },
      ],
    });
    const byOrdinal = (n: number | null) => (n === null ? null : structure.elements[n]);
    const table = structure.elements.find((e) => e.type === "table")!;
    const rows = structure.elements.filter((e) => e.type === "table_row");
    const cells = structure.elements.filter((e) => e.type === "table_cell");
    expect(TABLE.slice(table.start, table.end)).toBe("Hazard\n\nControl\n\nHot work\n\nPermit and fire watch");
    expect(rows.map((r) => TABLE.slice(r.start, r.end))).toEqual(["Hazard\n\nControl", "Hot work\n\nPermit and fire watch"]);
    expect(cells.map((c) => TABLE.slice(c.start, c.end))).toEqual(["Hazard", "Control", "Hot work", "Permit and fire watch"]);
    for (const row of rows) expect(byOrdinal(row.parentOrdinal)?.type).toBe("table");
    for (const cell of cells) expect(byOrdinal(cell.parentOrdinal)?.type).toBe("table_row");
    const inTableSeparators = structure.elements.filter((e) => e.type === "separator" && e.parentOrdinal !== null);
    expect(inTableSeparators.map((s) => byOrdinal(s.parentOrdinal)!.type)).toEqual(["table_row", "table", "table_row"]);
    expect(reconstruct(structure, TABLE)).toBe(TABLE);
  });

  it("keeps a whitespace-only cell as an empty cell", () => {
    const text = "A\n\n \n\nB";
    const structure = build(text, "docx", { blocks: [{ kind: "table", rows: [{ cells: [{ start: 0, end: 1 }, { start: 3, end: 4 }, { start: 6, end: 7 }] }] }] });
    const cells = structure.elements.filter((e) => e.type === "table_cell");
    expect(cells.map((c) => [c.start, c.end])).toEqual([[0, 1], [4, 4], [6, 7]]);
  });

  it("rejects a table with non-whitespace text between its cells", () => {
    const structure = build(TABLE, "docx", { blocks: [{ kind: "table", rows: [{ cells: [at(TABLE, "Hazard"), at(TABLE, "Hot work")] }] }] });
    expect(structure.hintIssues[0].message).toMatch(/non-whitespace text between cells/);
    expect(structure.elements.some((e) => e.type === "table")).toBe(false);
  });

  it("does not invent list or table structure for plain PDF text", () => {
    const text = "- Keep exits clear\n- Report hazards\nHazard Control\nHot work Permit";
    const types = new Set(build(text, "pdf").elements.map((e) => e.type));
    expect(types.has("list_item") || types.has("table")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Safety signals
// ---------------------------------------------------------------------------------------------

describe("safety signals", () => {
  it.each([
    ["emergency", "In an emergency, stop."],
    ["evacuation", "The evacuation route is posted."],
    ["fire", "A fire door is fitted."],
    ["hazard", "Report every hazard."],
    ["warning", "Read the warning label."],
    ["danger", "Danger of electric shock."],
    ["ppe", "Wear PPE on site."],
    ["personal_protective_equipment", "Wear personal protective equipment on site."],
    ["must_not", "Visitors must not enter."],
    ["never", "Never wedge doors open."],
    ["prohibited", "Smoking is prohibited."],
    ["mandatory", "Training is mandatory."],
    ["first_aid", "The first aid kit is here."],
    ["incident_reporting", "Incident reporting is required."],
  ])("detects %s", (term, text) => {
    expect(findSafetySignals(text).map((s) => s.term)).toContain(term);
  });

  it("covers every configured term", () => {
    expect([...SAFETY_SIGNAL_TERMS].sort()).toEqual([
      "danger", "emergency", "evacuation", "fire", "first_aid", "hazard", "incident_reporting", "mandatory", "must_not", "never", "personal_protective_equipment", "ppe", "prohibited", "warning",
    ]);
  });

  it("matches case-insensitively and across flexible whitespace in phrases", () => {
    const text = "FIRE. Ppe. MUST   NOT. First-Aid. first\taid. Report all incidents.";
    expect(findSafetySignals(text).map((s) => [s.term, text.slice(s.start, s.end)])).toEqual([
      ["fire", "FIRE"], ["ppe", "Ppe"], ["must_not", "MUST   NOT"], ["first_aid", "First-Aid"], ["first_aid", "first\taid"], ["incident_reporting", "Report all incidents"],
    ]);
  });

  it("does not match inside other words", () => {
    expect(findSafetySignals("He fired the fireworks; a firearm; neverland; dangerously; prewarning; emergencyroom; hazardously").map((s) => s.term)).toEqual([]);
  });

  it("finds multiple occurrences with exact offsets, and attaches them to elements and sections", () => {
    const text = "FIRE SAFETY\n\nIn case of fire, never use lifts. Fire doors never stay open.";
    const structure = build(text);
    expect(structure.signals.map((s) => [s.term, text.slice(s.start, s.end), s.elementOrdinal, s.sectionOrdinal])).toEqual([
      ["fire", "FIRE", 0, 0], ["fire", "fire", 2, 0], ["never", "never", 2, 0], ["fire", "Fire", 2, 0], ["never", "never", 2, 0],
    ]);
    expect(structure.elements[2].flags).toEqual(["fire", "never"]);
  });

  it("records signals only: no compliance, safety or status judgement exists in the output", () => {
    const structure = build("Fire exits are prohibited from being blocked.");
    expect(Object.keys(structure).sort()).toEqual(["elements", "extractionVersion", "format", "hintIssues", "sections", "signals", "structureVersion", "textLength", "textSha256"]);
    expect(Object.keys(structure.signals[0]).sort()).toEqual(["elementOrdinal", "end", "sectionOrdinal", "start", "term"]);
  });

  it("documents the negation limitation: a negated term is still flagged (it is a signal, not a meaning)", () => {
    expect(findSafetySignals("Smoking is not prohibited in the car park.").map((s) => s.term)).toEqual(["prohibited"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Parser hints: pages and validation
// ---------------------------------------------------------------------------------------------

describe("parser hints", () => {
  const TWO_PAGES = "1. Scope\nAll staff.\n\nPage two text continues here.";

  it("accepts verified PDF page spans and assigns pages to elements and sections", () => {
    const page2 = TWO_PAGES.indexOf("Page two");
    const structure = build(TWO_PAGES, "pdf", { pages: [{ page: 1, start: 0, end: page2 - 2 }, { page: 2, start: page2, end: TWO_PAGES.length }] });
    expect(structure.hintIssues).toEqual([]);
    expect(structure.elements.map((e) => [e.type, e.pageStart, e.pageEnd])).toEqual([
      ["heading", 1, 1], ["separator", 1, 1], ["paragraph", 1, 1], ["separator", null, null], ["paragraph", 2, 2],
    ]);
    expect(structure.sections[0]).toMatchObject({ pageStart: 1, pageEnd: 2 });
  });

  it("accepts empty pages as zero-length spans", () => {
    const text = "Page one.\n\nPage three.";
    const structure = build(text, "pdf", { pages: [{ page: 1, start: 0, end: 9 }, { page: 2, start: 9, end: 9 }, { page: 3, start: 11, end: text.length }] });
    expect(structure.elements.map((e) => e.pageStart)).toEqual([1, null, 3]);
  });

  it.each([
    ["pages out of sequence", [{ page: 2, start: 0, end: 5 }]],
    ["overlapping pages", [{ page: 1, start: 0, end: 20 }, { page: 2, start: 10, end: 30 }]],
    ["a page past the end of the text", [{ page: 1, start: 0, end: 9_999 }]],
    ["text outside every page", [{ page: 1, start: 0, end: 5 }]],
  ])("rejects %s and assigns no pages", (_label, pages) => {
    const structure = build(TWO_PAGES, "pdf", { pages });
    expect(structure.hintIssues).toEqual([expect.objectContaining({ hint: "pages", code: "invalid_page_hints" })]);
    expect(structure.elements.every((e) => e.pageStart === null && e.pageEnd === null)).toBe(true);
  });

  it("never gives DOCX elements a page, even when page spans are supplied", () => {
    const structure = build(TWO_PAGES, "docx", { pages: [{ page: 1, start: 0, end: TWO_PAGES.length }] });
    expect(structure.hintIssues[0].message).toMatch(/only accepted for PDF/);
    expect(structure.elements.every((e) => e.pageStart === null)).toBe(true);
  });

  it("never derives pages from page-marker text in the document", () => {
    const text = "Policy text.\n\n-- 1 of 2 --\n\nMore text.";
    const structure = build(text, "pdf");
    expect(structure.elements.every((e) => e.pageStart === null)).toBe(true);
    expect(contentShape(structure, text)).toEqual([["paragraph", "Policy text."], ["paragraph", "-- 1 of 2 --"], ["paragraph", "More text."]]);
  });

  it.each([
    ["an invalid offset", { blocks: [{ kind: "paragraph" as const, start: 0, end: 10_000 }] }],
    ["overlapping (conflicting) hints", { blocks: [{ kind: "paragraph" as const, start: 0, end: 10 }, { kind: "paragraph" as const, start: 5, end: 15 }] }],
    ["an unsupported hint kind", { blocks: [{ kind: "image", start: 0, end: 5 } as never] }],
    ["a whitespace-only hint", { blocks: [{ kind: "paragraph" as const, start: 8, end: 9 }] }],
    ["a heading hint for a PDF", { blocks: [{ kind: "heading" as const, start: 0, end: 8, level: 1 }] }],
  ])("rejects %s with an explicit issue and builds from plain text instead", (_label, hints) => {
    const structure = build(TWO_PAGES, "pdf", hints);
    expect(structure.hintIssues).toEqual([expect.objectContaining({ hint: "blocks", code: "invalid_block_hints" })]);
    expect(structure.elements.every((e) => e.method !== "parser_hint" && e.method !== "docx_style")).toBe(true);
  });

  it("classifies text that the hints do not cover with plain-text detection", () => {
    const text = "Hinted paragraph.\n\nFIRE SAFETY\n\nUnhinted paragraph.";
    const structure = build(text, "docx", { blocks: [{ kind: "paragraph", start: 0, end: 17 }] });
    expect(structure.elements.filter((e) => e.type !== "separator").map((e) => [e.type, e.method])).toEqual([
      ["paragraph", "parser_hint"], ["heading", "caps_line"], ["paragraph", "plain_text"],
    ]);
  });

  it("rejects invalid input with a structured failure", () => {
    expect(failure({ text: 42 as never, format: "pdf" }).code).toBe("invalid_input");
    expect(failure({ text: "x", format: "txt" as never }).code).toBe("invalid_input");
    expect(failure({ text: "x", format: "pdf", extractionVersion: 0 }).code).toBe("invalid_input");
  });
});

// ---------------------------------------------------------------------------------------------
// Limits and determinism
// ---------------------------------------------------------------------------------------------

describe("limits", () => {
  it("fails, never truncates, above the element limit", () => {
    const text = Array.from({ length: DOCUMENT_STRUCTURE_LIMITS.maxElements / 2 + 1 }, () => "a").join("\n\n");
    expect(failure({ text, format: "pdf" }).code).toBe("element_limit_exceeded");
  });

  it("fails above the section limit", () => {
    const text = Array.from({ length: DOCUMENT_STRUCTURE_LIMITS.maxSections + 1 }, () => "FIRE SAFETY").join("\n\n");
    expect(failure({ text, format: "pdf" }).code).toBe("section_limit_exceeded");
  });

  it("fails above the nesting limit for lists and headings", () => {
    const items = Array.from({ length: DOCUMENT_STRUCTURE_LIMITS.maxNestingDepth + 1 }, (_, i) => `Item ${i}`);
    const text = items.join("\n\n");
    let offset = 0;
    const blocks = items.map((item, level) => {
      const block = { kind: "list_item" as const, start: offset, end: offset + item.length, level, ordered: false };
      offset += item.length + 2;
      return block;
    });
    expect(failure({ text, format: "docx", hints: { blocks } }).code).toBe("nesting_limit_exceeded");
    expect(failure({ text: "Deep", format: "docx", hints: { blocks: [{ kind: "heading", start: 0, end: 4, level: 65 }] } }).code).toBe("nesting_limit_exceeded");
  });

  it("fails above the table-cell limit", () => {
    const count = DOCUMENT_STRUCTURE_LIMITS.maxTableCells + 1;
    const text = Array.from({ length: count }, () => "x").join("\n");
    const cells = Array.from({ length: count }, (_, i) => ({ start: i * 2, end: i * 2 + 1 }));
    expect(failure({ text, format: "docx", hints: { blocks: [{ kind: "table", rows: [{ cells }] }] } }).code).toBe("table_cell_limit_exceeded");
  });

  it("fails above the safety-signal limit", () => {
    const text = Array.from({ length: DOCUMENT_STRUCTURE_LIMITS.maxSignals + 1 }, () => "fire").join(" ");
    expect(failure({ text, format: "pdf" }).code).toBe("signal_limit_exceeded");
  });

  it("uses the approved limits", () => {
    expect(DOCUMENT_STRUCTURE_LIMITS).toMatchObject({ maxElements: 50_000, maxSections: 5_000, maxNestingDepth: 64, maxTableCells: 20_000 });
  });
});

describe("determinism and hashing", () => {
  const text = "SAFETY POLICY\n\n1. Fire\nNever wedge fire doors.\n\n2. First Aid\nKits are checked monthly.";

  it("produces the same structure and hash for the same input", () => {
    const a = build(text, "pdf", undefined, { extractionVersion: 2 });
    const b = build(text, "pdf", undefined, { extractionVersion: 2 });
    expect(a).toEqual(b);
    expect(hashDocumentStructure(a)).toBe(hashDocumentStructure(b));
    expect(hashDocumentStructure(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes independently of object key order", () => {
    const structure = build(text);
    const reordered = Object.fromEntries(Object.entries(structure).reverse()) as unknown as DocumentStructure;
    expect(hashDocumentStructure(reordered)).toBe(hashDocumentStructure(structure));
  });

  it("changes the hashes when the text or extraction version changes", () => {
    const base = build(text);
    expect(hashDocumentStructure(build(`${text} `))).not.toBe(hashDocumentStructure(base));
    expect(hashDocumentStructure(build(text, "pdf", undefined, { extractionVersion: 3 }))).not.toBe(hashDocumentStructure(base));
    expect(hashCanonicalText(text)).toBe(base.textSha256);
  });

  it("keeps a stable, pre-order element ordering", () => {
    const structure = build(text);
    expect(structure.elements.map((e) => e.ordinal)).toEqual(structure.elements.map((_, i) => i));
    expect([...structure.elements].sort((x, y) => x.start - y.start).map((e) => e.ordinal)).toEqual(structure.elements.map((e) => e.ordinal));
  });
});
